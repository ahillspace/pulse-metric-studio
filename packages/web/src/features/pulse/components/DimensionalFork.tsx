import { useEffect, useMemo, useRef, useState } from "react";
import { pulseDimensionalForkApi, type DimensionContext } from "../dimensional-fork-api";
import { useRegistry } from "../registry/controller";
import { createRequestSequencer } from "../dimensional-fork-requests";
import {
  applyDomainToggle,
  chooseValueMode,
  domainToggleState,
  filterDimensionValues,
  mergeDimensionValues,
  selectedProviderValues,
  uniqueDimensionValues,
  type DimensionValueMode,
  type PulseDimensionValue,
  type PulseFilterDimensionField,
} from "../dimensional-filter";
import {
  dimensionClauseSummary,
  removeDimensionClause,
  upsertDimensionClause,
  type StagedDimensionClause,
  type StagedDimensionValue,
} from "../fork-plan";

interface SourceMetric {
  id: string;
  label: string;
}

/** A filter every selected source already carries, resolved to an eligible field. */
export interface InheritedDimensionFilter {
  fieldId: string;
  fieldLabel: string;
  exclude: boolean;
  values: StagedDimensionValue[];
}

interface DimensionalForkProps {
  context?: DimensionContext;
  onSourceContextResolved?(id: string | undefined): void;
  sources: SourceMetric[];
  clauses: StagedDimensionClause[];
  /** Source filters; editing one starts from its current values. */
  inherited?: InheritedDimensionFilter[];
  onChange: (clauses: StagedDimensionClause[]) => void;
  onEditingState: (reason: string | null) => void;
  onCompatibilityResolved: (
    sourceContextKey: string,
    eligibleFields: PulseFilterDimensionField[],
  ) => void;
}

// Above this many rendered rows, switch from the multi-column grid to a
// virtualized single-column list. The auto fetch-all threshold is 1250 members,
// so every normal dimension keeps the grid; only a "Load all" of a very large
// domain (up to DIMENSION_VALUE_FETCH_CEILING) crosses over and gets windowed,
// which keeps the picker responsive no matter how many members are loaded.
const VALUE_GRID_MAX = 1500;

export function DimensionalFork({
  context = {},
  onSourceContextResolved,
  sources,
  clauses,
  inherited = [],
  onChange,
  onCompatibilityResolved,
  onEditingState,
}: DimensionalForkProps) {
  const sourceMetricIds = useMemo(
    () => sources.map((source) => source.id),
    [sources],
  );
  const sourceContextKey = sourceMetricIds.join("\u0000");
  const [filtersRequested, setFiltersRequested] = useState(false);
  const sourceContextId = useRef<string | undefined>();
  const requestContext = () => ({ ...context, sourceContextId: sourceContextId.current });
  const read = <T,>(request: () => Promise<T>) => useRegistry.getState().trackProviderOperation(request, context.owner);
  const [fields, setFields] = useState<PulseFilterDimensionField[]>([]);
  const [fieldId, setFieldId] = useState("");
  const [valueContext, setValueContext] = useState("");
  const [fieldsLoading, setFieldsLoading] = useState(false);
  const [fieldsError, setFieldsError] = useState<string | null>(null);
  const [memberCount, setMemberCount] = useState<number | null>(null);
  const [valueMode, setValueMode] = useState<DimensionValueMode | null>(null);
  // The full domain (fetch-all mode) or the current server match set (search).
  const [domain, setDomain] = useState<PulseDimensionValue[]>([]);
  const [matches, setMatches] = useState<PulseDimensionValue[]>([]);
  const [knownValues, setKnownValues] = useState<PulseDimensionValue[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  // Include (OPERATOR_EQUAL) vs exclude (OPERATOR_NOT_EQUAL) for the active clause.
  const [exclude, setExclude] = useState(false);
  const [search, setSearch] = useState("");
  const [valuesLoading, setValuesLoading] = useState(false);
  const [allLoading, setAllLoading] = useState(false);
  const [valuesError, setValuesError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const fieldsSeqRef = useRef(createRequestSequencer());
  const valuesSeqRef = useRef(createRequestSequencer());
  const searchSeqRef = useRef(createRequestSequencer());
  // True while a search fetch owns `valuesLoading`. Lets the clear-search path
  // release the spinner a superseded search left on, without clobbering the
  // count/fetch-all load (which owns the same flag on a field/source switch).
  const searchLoadingRef = useRef(false);
  // Tracks the source context the count effect last ran under, so it can skip
  // the stale (oldField, newSources) pair produced on a source switch.
  const countSourceKeyRef = useRef(sourceContextKey);

  useEffect(() => {
    setFieldsLoading(false);
    setFieldId("");
    setFields([]);
    setFieldsError(null);
    resetValues();
    // Invalidate any prior in-flight fields request even when we early-return
    // (e.g. selection cleared), so its late response cannot repopulate state.
    const token = fieldsSeqRef.current.next();
    sourceContextId.current = undefined;
    onSourceContextResolved?.(undefined);
    if (!filtersRequested || sourceMetricIds.length === 0) return;

    setFieldsLoading(true);
    void read(() => pulseDimensionalForkApi.fields(sourceMetricIds, requestContext()))
      .then((response) => {
        if (!fieldsSeqRef.current.isLatest(token)) return;
        sourceContextId.current = response.sourceContextId;
        onSourceContextResolved?.(response.sourceContextId);
        setFields(response.fields);
        onCompatibilityResolved(sourceContextKey, response.fields);
      })
      .catch((error) => {
        if (fieldsSeqRef.current.isLatest(token))
          setFieldsError(
            error instanceof Error ? error.message : String(error),
          );
      })
      .finally(() => {
        if (fieldsSeqRef.current.isLatest(token)) setFieldsLoading(false);
      });
  }, [sourceContextKey, filtersRequested]);

  // Field select: count the distinct members first, then either fetch the whole
  // domain (small) or wait for the user to search (large). One monotonic token
  // gates both the count and the fetch-all query so a superseded field switch
  // can never repopulate state.
  useEffect(() => {
    const sourceChanged = countSourceKeyRef.current !== sourceContextKey;
    countSourceKeyRef.current = sourceContextKey;
    resetValues();
    const token = valuesSeqRef.current.next();
    // Any pending search from a prior field is now stale.
    searchSeqRef.current.next();
    if (!fieldId || sourceMetricIds.length === 0) return;
    // On a source switch the fields effect resets fieldId to '' in the same
    // commit, but this effect still sees the stale fieldId. Skip that doomed
    // count(newSources, oldFieldId) pair (the server would 422 it); the
    // fieldId='' reset re-runs this effect clean.
    if (sourceChanged) return;

    const existingClause =
      clauses.find((clause) => clause.fieldId === fieldId) ??
      inherited.find((filter) => filter.fieldId === fieldId);
    const stagedValues = existingClause?.values ?? [];
    // The mode controls are already live while the count is pending.
    setExclude(existingClause?.exclude ?? false);
    setValuesLoading(true);
    void (async () => {
      try {
        const { count } = await read(() => pulseDimensionalForkApi.count(
          sourceMetricIds,
          fieldId,
          requestContext(),
        ));
        if (!valuesSeqRef.current.isLatest(token)) return;
        const mode = chooseValueMode(count);
        setMemberCount(count);
        setValueMode(mode);
        setValueContext(`${sourceContextKey}\u0000${fieldId}`);
        setKnownValues(uniqueDimensionValues(stagedValues));
        setSelectedKeys(new Set(stagedValues.map((entry) => entry.key)));

        if (mode !== "fetch-all") return;
        const page = await read(() => pulseDimensionalForkApi.values(
          sourceMetricIds,
          fieldId,
          "",
          requestContext(),
        ));
        if (!valuesSeqRef.current.isLatest(token)) return;
        const values = uniqueDimensionValues(page.values);
        setDomain(values);
        setKnownValues(mergeDimensionValues(values, stagedValues));
        setTruncated(page.truncated);
      } catch (error) {
        if (valuesSeqRef.current.isLatest(token))
          setValuesError(
            error instanceof Error ? error.message : String(error),
          );
      } finally {
        if (valuesSeqRef.current.isLatest(token)) setValuesLoading(false);
      }
    })();
  }, [fieldId, sourceContextKey]);

  // Search-required mode: query the provider for substring matches as the user
  // types. Fetch-all mode filters the already-loaded domain client-side, so it
  // never enters this effect.
  useEffect(() => {
    const token = searchSeqRef.current.next();
    if (valueMode !== "search-required") return;
    // Retire both the rows and the bulk-selection target before debouncing.
    setMatches([]);
    setTruncated(false);
    if (!search.trim()) {
      // Release a spinner left on by a search fetch this run supersedes; the
      // superseded fetch's gated .finally will not fire. Guard on the ref so we
      // never turn off the count/fetch-all load that owns the flag.
      if (searchLoadingRef.current) {
        searchLoadingRef.current = false;
        setValuesLoading(false);
      }
      return;
    }
    // Own the spinner synchronously, before the debounce elapses, so the empty
    // state ("No matching values.") cannot flash during the 250ms wait before
    // the query even fires.
    searchLoadingRef.current = true;
    setValuesLoading(true);
    setValuesError(null);
    const timer = window.setTimeout(() => {
      void read(() => pulseDimensionalForkApi.values(sourceMetricIds, fieldId, search.trim(), requestContext()))
        .then((page) => {
          if (!searchSeqRef.current.isLatest(token)) return;
          const values = uniqueDimensionValues(page.values);
          setMatches(values);
          setKnownValues((current) => mergeDimensionValues(current, values));
          setTruncated(page.truncated);
        })
        .catch((error) => {
          if (searchSeqRef.current.isLatest(token))
            setValuesError(
              error instanceof Error ? error.message : String(error),
            );
        })
        .finally(() => {
          if (searchSeqRef.current.isLatest(token)) {
            searchLoadingRef.current = false;
            setValuesLoading(false);
          }
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
    };
  }, [valueMode, fieldId, search, sourceContextKey]);

  const searchRequired = valueMode === "search-required";
  // Values shown as checkboxes: client-filtered domain in fetch-all mode, the
  // server match set in search-required mode.
  const visibleValues = searchRequired
    ? matches
    : filterDimensionValues(domain, search);
  // Values the Select-all toggle acts on: the whole domain in fetch-all mode so
  // it ignores the client filter; the current match set in search-required.
  const toggleValues = searchRequired ? matches : domain;
  const toggleState = domainToggleState(toggleValues, selectedKeys, {
    mode: valueMode ?? "fetch-all",
    truncated,
  });
  // Local search changes visible rows without restaging a large selection.
  const selectedValues = useMemo(
    () => selectedProviderValues(knownValues, selectedKeys),
    [knownValues, selectedKeys],
  );
  const selectedField = fields.find((field) => field.id === fieldId);
  // Including or excluding the only member of a dimension either changes
  // nothing or empties the metric, so such a field cannot scope a variant.
  const singleValue =
    valueMode === "fetch-all" &&
    !valuesLoading &&
    memberCount === 1 &&
    domain.length === 1
      ? domain[0]!
      : null;
  const inheritedById = new Map(inherited.map((filter) => [filter.fieldId, filter]));
  const inheritedFilter = inheritedById.get(fieldId);
  const stagedFieldIds = new Set(clauses.map((clause) => clause.fieldId));

  const toggleValue = (key: string) => {
    setSelectedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Every complete field selection updates the typed plan immediately.
  // No parallel staging buffer can diverge from the preview or submitted request.
  useEffect(() => {
    const editingFilters = Boolean(fieldId || clauses.length);
    const reason =
      editingFilters && fieldsLoading
        ? "Loading filter fields..."
        : editingFilters && fieldsError
          ? "Filter fields could not load."
          : fieldId && valuesError
            ? "Filter values could not load."
            : fieldId &&
                (valuesLoading ||
                  allLoading ||
                  valueContext !== `${sourceContextKey}\u0000${fieldId}`)
              ? "Loading filter values..."
              : fieldId && singleValue
                ? `${selectedField?.label ?? "This field"} has only one value, so it cannot scope a variant.`
                : fieldId && selectedValues.length === 0
                  ? "Choose values for the selected filter."
                  : null;
    onEditingState(reason);
    if (
      valueContext !== `${sourceContextKey}\u0000${fieldId}` ||
      !selectedField ||
      singleValue ||
      valuesLoading ||
      allLoading ||
      fieldsLoading ||
      valuesError ||
      !valueMode
    )
      return;
    const matchesSelection = (filter?: StagedDimensionClause) =>
      filter?.exclude === exclude &&
      filter.values.length === selectedKeys.size &&
      filter.values.every((value) => selectedKeys.has(value.key));
    // A source switch can make an explicit override match the inherited
    // filter. Keep it on inspection, but clear it if the user edits back.
    const staged = clauses.find((clause) => clause.fieldId === selectedField.id);
    const override = matchesSelection(staged) || !matchesSelection(inheritedFilter);
    const next = selectedValues.length && override
      ? upsertDimensionClause(clauses, {
          fieldId: selectedField.id,
          fieldLabel: selectedField.label,
          ...(selectedField.table ? { table: selectedField.table } : {}),
          exclude,
          ...(memberCount !== null ? { memberTotal: memberCount } : {}),
          values: knownValues.filter((value) => selectedKeys.has(value.key)),
        })
      : removeDimensionClause(clauses, selectedField.id);
    if (JSON.stringify(next) !== JSON.stringify(clauses)) onChange(next);
  }, [
    selectedField,
    inheritedFilter,
    selectedKeys,
    selectedValues,
    exclude,
    memberCount,
    fieldsLoading,
    fieldsError,
    fieldId,
    valuesLoading,
    allLoading,
    valuesError,
    valueMode,
    valueContext,
    sourceContextKey,
    clauses,
    singleValue,
    onChange,
    onEditingState,
  ]);

  // Load the whole domain on demand for a large (search-required) dimension.
  // Fetches every value in one query, then behaves like fetch-all mode so the
  // client filter and Select all act over the complete domain - there is no cap
  // on how many the user can then select.
  const loadAllValues = () => {
    if (!fieldId || allLoading) return;
    const token = valuesSeqRef.current.next();
    // Any pending search is now stale.
    searchSeqRef.current.next();
    searchLoadingRef.current = false;
    setAllLoading(true);
    setValuesError(null);
    void read(() => pulseDimensionalForkApi.values(sourceMetricIds, fieldId, "", { ...requestContext(), all: true }))
      .then((page) => {
        if (!valuesSeqRef.current.isLatest(token)) return;
        const values = uniqueDimensionValues(page.values);
        setDomain(values);
        setKnownValues((current) => mergeDimensionValues(current, values));
        setMatches([]);
        setSearch("");
        setTruncated(page.truncated);
        setValueMode("fetch-all");
      })
      .catch((error) => {
        if (valuesSeqRef.current.isLatest(token))
          setValuesError(
            error instanceof Error ? error.message : String(error),
          );
      })
      .finally(() => {
        if (valuesSeqRef.current.isLatest(token)) setAllLoading(false);
      });
  };

  function resetValues() {
    searchLoadingRef.current = false;
    setAllLoading(false);
    setMemberCount(null);
    setValueMode(null);
    setValueContext("");
    setDomain([]);
    setMatches([]);
    setKnownValues([]);
    setSelectedKeys(new Set());
    setExclude(false);
    setSearch("");
    setValuesLoading(false);
    setValuesError(null);
    setTruncated(false);
  }

  const searchPlaceholder = searchRequired
    ? "Type to search values"
    : "Filter loaded values";
  const showEmpty =
    !valuesLoading &&
    !valuesError &&
    visibleValues.length === 0 &&
    (!searchRequired || Boolean(search.trim()));

  return (
    <section className="dimension-fork" aria-labelledby="dimension-fork-title">
      <div className="subpanel-title" id="dimension-fork-title">
        Filters
      </div>
      {(clauses.length > 0 || inherited.length > 0) && (
        <div className="pulse-clause-list" aria-label="Selected filters">
          {inherited
            .filter((filter) => !stagedFieldIds.has(filter.fieldId))
            .map((filter) => (
              <div className="pulse-clause" key={filter.fieldId}>
                <span>
                  <strong>{filter.fieldLabel}</strong>:{" "}
                  {inheritedSummary(filter)}
                  <small className="pulse-clause-origin"> · Scoped</small>
                </span>
                <button
                  className="btn small"
                  type="button"
                  onClick={() => setFieldId(filter.fieldId)}
                  aria-label={`Edit ${filter.fieldLabel} filter`}
                >
                  Edit
                </button>
              </div>
            ))}
          {clauses.map((clause) => (
            <div
              className="pulse-clause"
              key={clause.fieldId}
              title={
                clause.table
                  ? `${clause.fieldLabel} - ${clause.table}`
                  : clause.fieldLabel
              }
            >
              <span>
                <strong>{clause.fieldLabel}</strong>:{" "}
                {dimensionClauseSummary(clause)}
              </span>
              <button
                className="btn small"
                type="button"
                onClick={() => setFieldId(clause.fieldId)}
                aria-label={`Edit ${clause.fieldLabel} filter`}
              >
                Edit
              </button>
              <button
                className="btn small"
                type="button"
                aria-label={`${inheritedById.has(clause.fieldId) ? "Revert" : "Remove"} ${clause.fieldLabel} filter`}
                onClick={() => {
                  if (fieldId === clause.fieldId) setFieldId("");
                  onChange(removeDimensionClause(clauses, clause.fieldId));
                }}
              >
                {inheritedById.has(clause.fieldId) ? "Revert" : "Remove"}
              </button>
            </div>
          ))}
        </div>
      )}

      {!filtersRequested && <button className="btn small" type="button" disabled={!sourceMetricIds.length} onClick={() => setFiltersRequested(true)}>Add filters</button>}
      {filtersRequested && <div className="dimension-fork-controls">
        <label>
          <span>Dimension field</span>
          <select
            aria-label="Dimension field"
            value={fieldId}
            disabled={
              sourceMetricIds.length === 0 ||
              fieldsLoading ||
              Boolean(fieldsError)
            }
            onChange={(event) => setFieldId(event.target.value)}
          >
            <option value="">
              {fieldsLoading ? "Loading fields..." : "Select a field"}
            </option>
            {fields.map((field) => (
              <option key={field.id} value={field.id}>
                {field.table ? `${field.label} - ${field.table}` : field.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Search values</span>
          <input
            type="search"
            aria-label="Search dimension values"
            placeholder={searchPlaceholder}
            value={search}
            disabled={!fieldId || valueMode === null || allLoading}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
      </div>}

      {sourceMetricIds.length === 0 && (
        <p className="section-hint">Select metrics to create variants.</p>
      )}
      {fieldsError && (
        <div className="dimension-fork-error" role="alert">
          Fields could not load: {fieldsError}
        </div>
      )}
      {filtersRequested && !fieldsLoading &&
        sourceMetricIds.length > 0 &&
        !fieldsError &&
        fields.length === 0 && (
          <p className="section-hint">
            No filter fields are available for these metrics.
          </p>
        )}
      {fieldId && singleValue && (
        <p className="section-hint" role="status">
          {selectedField?.label ?? "This field"} has one value (
          <strong>{singleValue.label}</strong>), so filtering on it would not
          change the metric.
        </p>
      )}
      {fieldId && !singleValue && (
        <div className="dimension-value-picker">
          <div
            className="dimension-value-mode"
            role="radiogroup"
            aria-label="Filter mode"
          >
            <label className="dimension-value-mode-option">
              <input
                type="radio"
                name="dimension-filter-mode"
                checked={!exclude}
                onChange={() => setExclude(false)}
              />
              <span>Include selected</span>
            </label>
            <label className="dimension-value-mode-option">
              <input
                type="radio"
                name="dimension-filter-mode"
                checked={exclude}
                onChange={() => setExclude(true)}
              />
              <span>Exclude selected</span>
            </label>
          </div>
          <p className="section-hint">
            {exclude
              ? "Excluded values are removed; every other member (including any added later) stays in the metric."
              : "Only the selected values are kept. Members added to the datasource later are not included."}
          </p>
          <div className="dimension-value-toolbar">
            <button
              className="btn small"
              type="button"
              disabled={toggleState.disabled}
              title={toggleState.reason}
              onClick={() =>
                setSelectedKeys((current) =>
                  applyDomainToggle(toggleState, toggleValues, current),
                )
              }
            >
              {toggleState.action === "deselect"
                ? "Deselect all"
                : searchRequired
                  ? "Select all matches"
                  : "Select all"}
            </button>
            {toggleState.action !== "deselect" && selectedKeys.size > 0 && (
              <button
                className="btn small"
                type="button"
                onClick={() => setSelectedKeys(new Set())}
              >
                Deselect all
              </button>
            )}
            <span className="dimension-value-count">
              {selectedKeys.size} selected
            </span>
            {memberCount !== null && (
              <span
                className="dimension-value-count"
                title="Total distinct members in this dimension"
              >
                Total members: {memberCount.toLocaleString()}
              </span>
            )}
            {valuesLoading && (
              <span className="dimension-value-state" role="status">
                Loading values...
              </span>
            )}
          </div>
          {searchRequired &&
            !search.trim() &&
            !valuesLoading &&
            memberCount !== null && (
              <div className="dimension-load-all">
                <p className="section-hint">
                  This dimension has {memberCount.toLocaleString()} members -
                  type to search, or load them all.
                </p>
                <button
                  className="btn small"
                  type="button"
                  disabled={allLoading}
                  onClick={loadAllValues}
                >
                  {allLoading
                    ? `Loading all ${memberCount.toLocaleString()}...`
                    : `Load all ${memberCount.toLocaleString()} values`}
                </button>
              </div>
            )}
          {searchRequired && truncated && (
            <p className="section-hint warn">
              Showing the first {matches.length} matches. Refine your search to
              narrow the results.
            </p>
          )}
          {!valuesLoading && toggleState.reason && (
            <p className="section-hint warn">{toggleState.reason}</p>
          )}
          {valuesError && (
            <div className="dimension-fork-error" role="alert">
              Values could not load: {valuesError}
            </div>
          )}
          {showEmpty && (
            <div className="empty-note">
              {search.trim() ? "No matching values." : "No selectable values."}
            </div>
          )}
          {visibleValues.length > 0 &&
            (visibleValues.length > VALUE_GRID_MAX ? (
              <VirtualizedValueList
                key={`${fieldId}:${visibleValues.length}`}
                items={visibleValues}
                selectedKeys={selectedKeys}
                exclude={exclude}
                onToggle={toggleValue}
              />
            ) : (
              <div
                className="dimension-value-options"
                role="group"
                aria-label="Dimension values"
              >
                {visibleValues.map((entry) => {
                  const isSelected = selectedKeys.has(entry.key);
                  return (
                    <label
                      key={entry.key}
                      className={`dimension-value-option${exclude && isSelected ? " is-excluded" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleValue(entry.key)}
                      />
                      <span>{entry.label}</span>
                    </label>
                  );
                })}
              </div>
            ))}
        </div>
      )}
    </section>
  );
}

function inheritedSummary(filter: InheritedDimensionFilter): string {
  const shown = filter.values.slice(0, 4).map((value) => value.label).join(", ");
  const more = filter.values.length > 4 ? ` and ${filter.values.length - 4} more` : "";
  return `${filter.exclude ? "excluding " : ""}${shown}${more}`;
}

// Fixed-height windowed list for very large value sets: only the rows in (and
// near) the viewport are mounted, so a domain of tens of thousands of members
// renders and scrolls smoothly instead of freezing the WebView. Selection and
// Select-all still act over the full domain upstream - this only bounds the DOM.
const VALUE_ROW_HEIGHT = 30;
const VALUE_VIEWPORT_HEIGHT = 300;
const VALUE_OVERSCAN = 8;

function VirtualizedValueList({
  items,
  selectedKeys,
  exclude,
  onToggle,
}: {
  items: PulseDimensionValue[];
  selectedKeys: Set<string>;
  exclude: boolean;
  onToggle: (key: string) => void;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const total = items.length;
  const firstVisible = Math.max(
    0,
    Math.floor(scrollTop / VALUE_ROW_HEIGHT) - VALUE_OVERSCAN,
  );
  const windowRows =
    Math.ceil(VALUE_VIEWPORT_HEIGHT / VALUE_ROW_HEIGHT) + VALUE_OVERSCAN * 2;
  const lastVisible = Math.min(total, firstVisible + windowRows);
  const slice = items.slice(firstVisible, lastVisible);
  return (
    <div
      className="dimension-value-virtual"
      role="group"
      aria-label="Dimension values"
      style={{
        height: VALUE_VIEWPORT_HEIGHT,
        overflowY: "auto",
        position: "relative",
      }}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
    >
      <div style={{ height: total * VALUE_ROW_HEIGHT, position: "relative" }}>
        {slice.map((entry, offset) => {
          const index = firstVisible + offset;
          const isSelected = selectedKeys.has(entry.key);
          return (
            <label
              key={entry.key}
              className={`dimension-value-option${exclude && isSelected ? " is-excluded" : ""}`}
              style={{
                position: "absolute",
                top: index * VALUE_ROW_HEIGHT,
                left: 0,
                right: 0,
                height: VALUE_ROW_HEIGHT,
              }}
            >
              <input
                type="checkbox"
                checked={isSelected}
                onChange={() => onToggle(entry.key)}
              />
              <span
                className="dimension-value-virtual-label"
                title={entry.label}
              >
                {entry.label}
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}
