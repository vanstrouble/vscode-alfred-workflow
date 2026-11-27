#!/bin/zsh

# Alfred Run Script (zsh, "with input as argv").
#   $1          -> "remove:<uri>" | "remove:all"
#   $vscode_db  -> database path passed by recent_files_and_projects.js.
#
# VS Code ≥1.118 stores the list in ~/.vscode-shared/sharedStorage/state.vscdb
# (older versions used .../globalStorage/state.vscdb). Update both known keys.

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
    # Keep the URI exactly as stored in the database and escape single quotes.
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
