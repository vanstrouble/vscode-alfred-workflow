#!/bin/zsh

# Alfred Run Script (zsh, "with input as argv").
#   $1          -> "remove:<uri>" | "remove:all"
#   $vscode_db  -> ruta de la DB, la envía recent_files_and_projects.js en la variable de la mod.
#
# VS Code ≥1.118 guarda la lista en ~/.vscode-shared/sharedStorage/state.vscdb
# (antes: .../globalStorage/state.vscdb). Se actualizan ambas claves conocidas.

db="${vscode_db}"
arg="${1}"
keys="'history.recentlyOpenedPathsList','recently.opened'"

if [[ ! -f "${db}" ]]; then
    echo "Error: VS Code database not found (${db:-vscode_db unset})" >&2
    exit 1
fi

if [[ "${arg}" == "remove:all" ]]; then
    sql="UPDATE ItemTable
         SET value = json_set(value, '\$.entries', json('[]'))
         WHERE key IN (${keys}) AND json_valid(value);"
else
    # URI exacta tal cual está guardada en la DB (sin decodificar) + escape de comillas
    uri="${arg#remove:}"
    q="'"
    uri="${uri//${q}/${q}${q}}"
    sql="UPDATE ItemTable
         SET value = json_set(value, '\$.entries', json((
             SELECT json_group_array(json(e.value))
             FROM json_each(ItemTable.value, '\$.entries') AS e
             WHERE COALESCE(
                 json_extract(e.value, '\$.folderUri'),
                 json_extract(e.value, '\$.workspace.configPath'),
                 json_extract(e.value, '\$.fileUri')
             ) IS NOT '${uri}'
         )))
         WHERE key IN (${keys}) AND json_valid(value);"
fi

/usr/bin/sqlite3 -cmd ".timeout 3000" "${db}" "${sql}" || exit 1
echo "Updated recent projects"
