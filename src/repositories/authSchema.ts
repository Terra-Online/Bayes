// A filtered sqlite_master still reads every unrelated index and trigger.
// Drive the table-valued pragma by model name and retain the introspector's
// original type and name exclusions. The equality check is case sensitive.
export function readAuthCatalog(db: D1Database, names: string[], filters: unknown[]) {
  return db
    .prepare(`SELECT t.name, t.type,
        (SELECT json_group_array(json_array(cid,name,type,"notnull",dflt_value,pk))
         FROM pragma_table_info(t.name)) AS columns_json
        FROM json_each(?) AS model CROSS JOIN pragma_table_list(model.value) AS t
        WHERE t.schema = 'main' AND t.name = model.value AND t.type IN (?, ?)
          AND t.name NOT LIKE ? AND t.name NOT LIKE ? AND t.name != ? AND t.name != ?`)
    .bind(JSON.stringify(names), ...filters)
    .all<{ name: string; type: string; columns_json: string }>();
}
