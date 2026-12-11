type Values = Readonly<Record<string, unknown>>;
type Kind = 'projects' | 'cycles';
type PersonLabel = (id: string) => string | undefined;
type Field = { key: string; label: string };
const fields: Record<Kind, readonly Field[]> = {
  projects: [
    { key: 'name', label: 'Name' },
    { key: 'description', label: 'Description' },
    { key: 'start_date', label: 'Start date' },
    { key: 'target_date', label: 'Target date' },
    { key: 'status', label: 'Status' },
    { key: 'health', label: 'Health' },
    { key: 'lead_id', label: 'Lead' },
  ],
  cycles: [
    { key: 'name', label: 'Name' },
    { key: 'start_date', label: 'Start date' },
    { key: 'end_date', label: 'End date' },
  ],
};
function displayValue(key: string, value: unknown, personLabel: PersonLabel) {
  if (value === null || value === '') return key === 'lead_id' ? 'Unassigned' : 'Not set';
  if (typeof value !== 'string') return 'Unavailable';
  if (key === 'lead_id') return personLabel(value)?.trim() || 'Person unavailable';
  return key === 'status' || key === 'health' ? value.replaceAll('_', ' ') : value;
}
/** Only fields sent by an existing plan's full-snapshot PATCH belong in this decision. */
export function planningConflictRows(
  kind: Kind,
  local: Values,
  server: Values,
  personLabel: PersonLabel,
) {
  return fields[kind].flatMap(({ key, label }) =>
    Object.is(local[key], server[key])
      ? []
      : [
          {
            key,
            label,
            local: displayValue(key, local[key], personLabel),
            server: displayValue(key, server[key], personLabel),
          },
        ],
  );
}
export function PlanConflictComparison({
  kind,
  local,
  server,
  personLabel,
}: {
  kind: Kind;
  local: Values;
  server: Values;
  personLabel: PersonLabel;
}) {
  const rows = planningConflictRows(kind, local, server, personLabel);
  return (
    <div className="plan-conflict-comparison">
      {rows.length === 0 ? (
        <p>Your draft matches these server fields.</p>
      ) : (
        rows.map((row) => (
          <fieldset
            className="plan-conflict-field"
            aria-label={row.label + ' difference'}
            key={row.key}
          >
            <legend>
              <strong>{row.label}</strong>
            </legend>
            <dl>
              <dt>Your draft</dt>
              <dd>{row.local}</dd>
              <dt>On server</dt>
              <dd>{row.server}</dd>
            </dl>
          </fieldset>
        ))
      )}
    </div>
  );
}
