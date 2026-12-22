// Reads table and column definitions and reduces them to the shape the mapper and engine use.

const TYPE_MAP = {
  StringType: 'string', MemoType: 'memo', IntegerType: 'int', BigIntType: 'bigint', DecimalType: 'decimal',
  DoubleType: 'double', MoneyType: 'money', BooleanType: 'bool', DateTimeType: 'datetime', PicklistType: 'choice',
  MultiSelectPicklistType: 'multichoice', StateType: 'state', StatusType: 'status', LookupType: 'lookup',
  OwnerType: 'owner', CustomerType: 'customer', UniqueidentifierType: 'uniqueid', ImageType: 'image',
  FileType: 'file', EntityNameType: 'entityname', PartyListType: 'partylist', VirtualType: 'virtual',
  ManagedPropertyType: 'managed', CalendarRulesType: 'other',
};

const label = l => l?.UserLocalizedLabel?.Label ?? l?.LocalizedLabels?.[0]?.Label ?? null;
const NAME = /^[a-z0-9_]+$/i;

export function newCache() {
  return { tables: null, columns: new Map() };
}

/** Map of logicalName → table. */
export function getTables(conn) {
  conn.cache.tables ??= (async () => {
    const rows = await conn.client.getAll(
      'EntityDefinitions?$select=LogicalName,DisplayName,EntitySetName,PrimaryIdAttribute,PrimaryNameAttribute,IsCustomEntity,IsIntersect,IsActivity,OwnershipType');
    const map = new Map();
    for (const t of rows) {
      if (!t.EntitySetName || !t.PrimaryIdAttribute) continue;
      map.set(t.LogicalName, {
        logicalName: t.LogicalName,
        displayName: label(t.DisplayName) ?? t.LogicalName,
        entitySetName: t.EntitySetName,
        primaryId: t.PrimaryIdAttribute,
        primaryName: t.PrimaryNameAttribute ?? null,
        isCustom: !!t.IsCustomEntity,
        isIntersect: !!t.IsIntersect,
        isActivity: !!t.IsActivity,
        ownership: t.OwnershipType ?? null,
      });
    }
    return map;
  })().catch(e => { conn.cache.tables = null; throw e; });
  return conn.cache.tables;
}

/** Map of logicalName → column for one table. */
export function getColumns(conn, table) {
  if (!NAME.test(table)) return Promise.reject(new Error(`Not a valid table name: ${table}`));
  if (!conn.cache.columns.has(table)) {
    conn.cache.columns.set(table, loadColumns(conn.client, table).catch(e => { conn.cache.columns.delete(table); throw e; }));
  }
  return conn.cache.columns.get(table);
}

async function loadColumns(client, table) {
  const base = `EntityDefinitions(LogicalName='${table}')`;
  const optionKinds = ['Picklist', 'MultiSelectPicklist', 'State', 'Status', 'Boolean'];
  const [attrs, rels, ...sets] = await Promise.all([
    client.getAll(`${base}/Attributes`),
    client.getAll(`${base}/ManyToOneRelationships?$select=ReferencingAttribute,ReferencedEntity,ReferencingEntityNavigationPropertyName`).catch(() => []),
    ...optionKinds.map(k => client.getAll(`${base}/Attributes/Microsoft.Dynamics.CRM.${k}AttributeMetadata?$select=LogicalName&$expand=OptionSet`).catch(() => [])),
  ]);

  const options = new Map();
  for (const list of sets) {
    for (const a of list) {
      const os = a.OptionSet;
      if (!os) continue;
      if (os.TrueOption || os.FalseOption) {
        options.set(a.LogicalName, [
          { value: 0, label: label(os.FalseOption?.Label) ?? 'No' },
          { value: 1, label: label(os.TrueOption?.Label) ?? 'Yes' },
        ]);
      } else {
        options.set(a.LogicalName, (os.Options ?? []).map(o => ({
          value: o.Value, label: label(o.Label) ?? String(o.Value), ...(o.State != null ? { state: o.State } : {}),
        })));
      }
    }
  }

  const navProps = new Map();
  for (const r of rels) {
    if (!navProps.has(r.ReferencingAttribute)) navProps.set(r.ReferencingAttribute, {});
    navProps.get(r.ReferencingAttribute)[r.ReferencedEntity] = r.ReferencingEntityNavigationPropertyName;
  }

  const map = new Map();
  for (const a of attrs) {
    const type = TYPE_MAP[a.AttributeTypeName?.Value] ?? TYPE_MAP[`${a.AttributeType}Type`] ?? 'other';
    const col = {
      name: a.LogicalName,
      display: label(a.DisplayName) ?? a.LogicalName,
      type,
      required: a.RequiredLevel?.Value ?? 'None',
      create: a.IsValidForCreate !== false,
      update: a.IsValidForUpdate !== false,
      read: a.IsValidForRead !== false,
      isPrimaryId: !!a.IsPrimaryId,
      isPrimaryName: !!a.IsPrimaryName,
      attributeOf: a.AttributeOf ?? null,
      custom: !!a.IsCustomAttribute,
      sourceType: a.SourceType ?? 0,
    };
    if (a.MaxLength != null) col.maxLength = a.MaxLength;
    if (typeof a.MinValue === 'number') col.min = a.MinValue;
    if (typeof a.MaxValue === 'number') col.max = a.MaxValue;
    if (a.Precision != null) col.precision = a.Precision;
    if (type === 'datetime') {
      col.dateBehavior = a.DateTimeBehavior?.Value ?? 'UserLocal';
      col.dateFormat = a.Format ?? 'DateAndTime';
    }
    if (type === 'bool') col.options = options.get(a.LogicalName) ?? [{ value: 0, label: 'No' }, { value: 1, label: 'Yes' }];
    else if (options.has(a.LogicalName)) col.options = options.get(a.LogicalName);
    if (type === 'lookup' || type === 'owner' || type === 'customer') {
      col.navProps = { ...(navProps.get(a.LogicalName) ?? {}) };
      // Owner columns have one relationship to the abstract "owner" table that accepts users and teams alike.
      if (col.navProps.owner) for (const t of a.Targets ?? ['systemuser', 'team']) col.navProps[t] ??= col.navProps.owner;
      col.targets = a.Targets?.length ? a.Targets : Object.keys(col.navProps);
    }
    map.set(col.name, col);
  }
  return map;
}
