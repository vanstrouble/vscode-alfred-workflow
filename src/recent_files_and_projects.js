ObjC.import("Foundation");

const FILE_MANAGER = $.NSFileManager.defaultManager;
const HOME = ObjC.unwrap(
	$.NSProcessInfo.processInfo.environment.objectForKey("HOME")
);

// VS Code ≥1.118 stores the list in ~/<dataFolder>-shared/sharedStorage/state.vscdb.
// Older versions used ~/Library/Application Support/<App>/User/globalStorage/state.vscdb.
// Current key: history.recentlyOpenedPathsList. Some builds use recently.opened.
const VARIANTS = [
	{ app: "Code", shared: [".vscode-shared"] },
	{ app: "Code - Insiders", shared: [".vscode-insiders-shared"] },
	{ app: "VSCodium", shared: [".vscode-oss-shared", ".vscodium-shared"] },
];
const STATE_KEYS = ["recently.opened", "history.recentlyOpenedPathsList"];

/**
 * Executes a shell command using NSTask (faster than doShellScript)
 * @param {string} command - Command to execute
 * @returns {string|null} Output or null on error
 */
function runShell(command) {
	try {
		const task = $.NSTask.alloc.init;
		const stdout = $.NSPipe.pipe;

		task.launchPath = "/bin/zsh";
		task.arguments = ["-c", command];
		task.standardOutput = stdout;
		task.standardError = $.NSPipe.pipe;

		task.launch;
		task.waitUntilExit;

		if (task.terminationStatus !== 0) return null;

		const data = stdout.fileHandleForReading.readDataToEndOfFile;
		if (!data || data.length === 0) return null;

		return ObjC.unwrap(
			$.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)
		);
	} catch (e) {
		return null;
	}
}

/**
 * Checks if a file exists at path
 */
function fileExists(path) {
	return FILE_MANAGER.fileExistsAtPath(path);
}

/**
 * Gets basename from path
 */
function getBasename(path) {
	const parts = path.split("/");
	return parts[parts.length - 1] || parts[parts.length - 2] || path;
}

/**
 * Gets dirname from path
 */
function getDirname(path) {
	const parts = path.split("/");
	parts.pop();
	return parts.join("/") || "/";
}

/**
 * Gets git branches for multiple paths in parallel (much faster)
 * @param {string[]} paths - Array of directory paths
 * @returns {Object} Map of path -> branch name
 */
function getGitBranchesParallel(paths) {
    if (paths.length === 0) return {};

    // Output "path:branch" for each repository.
    const script = paths.map(p =>
        `(cd "${p}" 2>/dev/null && echo "${p}:$(git rev-parse --abbrev-ref HEAD 2>/dev/null)")`
    ).join(" & ");

    const result = runShell(`{ ${script}; wait; } 2>/dev/null`);
    if (!result) return {};

    const branches = {};
    result.trim().split("\n").forEach(line => {
        const colonIndex = line.lastIndexOf(":");
        if (colonIndex > 0) {
            const path = line.substring(0, colonIndex);
            const branch = line.substring(colonIndex + 1);
            if (branch && branch !== "HEAD") {
                branches[path] = branch;
            }
        }
    });
    return branches;
}

/**
 * Reads the recent entries from a database.
 * Returns an array when the key exists, or null when it cannot be read.
 */
function queryEntries(dbPath) {
	const keys = STATE_KEYS.map((k) => `'${k}'`).join(",");
	const query = `SELECT json_extract(value, '$.entries') FROM ItemTable WHERE key IN (${keys}) AND json_extract(value, '$.entries') IS NOT NULL ORDER BY CASE key WHEN 'recently.opened' THEN 0 ELSE 1 END LIMIT 1;`;
	const result = runShell(`/usr/bin/sqlite3 -cmd ".timeout 1000" "${dbPath}" "${query}"`);
	if (!result || !result.trim()) return null;
	try {
		const entries = JSON.parse(result.trim());
		return Array.isArray(entries) ? entries : null;
	} catch (e) {
		return null;
	}
}

/**
 * Finds the recent list in the first installed VS Code variant.
 * Order: shared DB (1.118+) -> legacy globalStorage DB -> storage.json.
 * @returns {{entries: Object[], dbPath: string|null}|null}
 */
function findRecent() {
	for (const { app, shared } of VARIANTS) {
		const globalStorage = `${HOME}/Library/Application Support/${app}/User/globalStorage`;
		const dbs = [
			...shared.map((dir) => `${HOME}/${dir}/sharedStorage/state.vscdb`),
			`${globalStorage}/state.vscdb`,
		].filter(fileExists);

		if (!dbs.length) continue;

		for (const dbPath of dbs) {
			const entries = queryEntries(dbPath);
			if (entries) return { entries, dbPath };
		}
		// No database key found. Use the read-only storage.json fallback.
		return { entries: getRecentEntriesFromStorage(`${globalStorage}/storage.json`), dbPath: null };
	}
	return null;
}

/**
 * Fallback for VS Code versions where recent paths moved from state.vscdb
 * to globalStorage/storage.json.
 */
function getRecentEntriesFromStorage(storagePath) {
    if (!fileExists(storagePath)) return [];

    try {
        const content = ObjC.unwrap(
            $.NSString.stringWithContentsOfFileEncodingError(
                storagePath,
                $.NSUTF8StringEncoding,
                null
            )
        );
        if (!content) return [];

        const data = JSON.parse(content);
        const recentMenuItems = data.lastKnownMenubarData?.menus?.File?.items
            ?.find((item) => item.id === "submenuitem.MenubarRecentMenu")
            ?.submenu?.items || [];

        return recentMenuItems.flatMap((item) => {
            if (item.id === "openRecentWorkspace" && item.uri?.path) {
                return { workspace: { configPath: `file://${item.uri.path}` } };
            }
            if (item.id === "openRecentFolder" && item.uri?.path) {
                return { folderUri: `file://${item.uri.path}` };
            }
            if (item.id === "openRecentFile" && item.uri?.path) {
                return { fileUri: `file://${item.uri.path}` };
            }
            return [];
        });
    } catch (e) {
        return [];
    }
}

/**
 * Parses a URI string to a local file path
 * @param {string} uri - URI to parse
 * @returns {string|null} Local path or null if remote/invalid
 */
function parseUri(uri) {
	if (!uri || uri.startsWith("vscode-remote://")) return null;
	return decodeURIComponent(uri.replace("file://", ""));
}

/**
 * Extracts path and type from an entry
 * @param {Object} entry - Entry object
 * @returns {{path: string, uri: string, type: string, name: string}|null}
 */
function extractEntryInfo(entry) {
	if (entry.folderUri) {
		const path = parseUri(entry.folderUri);
		return path ? { path, uri: entry.folderUri, type: "folder", name: getBasename(path) } : null;
	}

	if (entry.workspace?.configPath) {
		const path = parseUri(entry.workspace.configPath);
		return path ? { path, uri: entry.workspace.configPath, type: "workspace", name: getBasename(path).replace(".code-workspace", "") } : null;
	}

	if (entry.fileUri) {
		const path = parseUri(entry.fileUri);
		return path ? { path, uri: entry.fileUri, type: "file", name: getBasename(path) } : null;
	}

	return null;
}

/**
 * Creates error/info item for Alfred.
 * DRY: Extracted common pattern for error messages.
 * @param {string} title - Title of the message.
 * @param {string} subtitle - Subtitle of the message.
 * @param {string} iconPath - Optional icon path.
 * @returns {object} Alfred response object.
 */
function createInfoItem(title, subtitle, iconPath = "icon.png") {
	return {
		items: [{ title, subtitle, valid: false, icon: { path: iconPath } }]
	};
}

/**
 * Parses a single entry into Alfred item format
 * @param {Object} entry - Entry object
 * @param {Object} branchMap - Map of path -> branch name
 * @param {string|null} dbPath - Source database path for remove actions.
 */
function parseEntry(entry, branchMap = {}, dbPath = null) {
    const info = extractEntryInfo(entry);
    if (!info || !fileExists(info.path)) return null;

    const { path, uri, type, name } = info;
    const prettyPath = path.replace(HOME, "~");
    const dirPath = getDirname(prettyPath);

    // Get git branch from pre-fetched map (only for folders)
    const branch = type === "folder" ? branchMap[path] : null;
    const subtitle = branch ? `${dirPath} • ${branch}` : dirPath;

    return {
        uid: path,
        title: name,
        subtitle: subtitle,
        arg: path,
        autocomplete: name,
        match: `${name} ${path}`,
        type: "file",
        icon: type === "workspace"
            ? { path: "workspace.png" }
            : { type: "fileicon", path: path },
        // `action` feeds the Conditional: "open" | "remove" | "remove_all".
        // Mods set their own variables, so each one declares `action` explicitly.
        variables: { action: "open" },
        mods: dbPath
            ? {
                  ctrl: {
                      subtitle: "⌃ Remove from recent projects",
                      arg: uri, // raw, undecoded URI: matches what is stored in the DB
                      variables: { action: "remove", vscode_db: dbPath },
                  },
                  "ctrl+shift": {
                      subtitle: "⌃⇧ Remove all recent projects",
                      arg: uri,
                      variables: { action: "remove_all", vscode_db: dbPath },
                  },
              }
            : {},
    };
}

/**
 * Main entry point for Alfred Script Filter.
 * Optimized: Uses createInfoItem, cleaner error handling.
 */
function run() {
    const recent = findRecent();

    if (!recent) {
        return JSON.stringify(createInfoItem(
            "VS Code not found",
            "Could not locate VS Code database"
        ));
    }

    const { entries, dbPath } = recent;

    if (!entries.length) {
        return JSON.stringify(createInfoItem(
            "No recent projects",
            "Open some projects in VS Code first"
        ));
    }

    // Extract folder paths for parallel git branch fetching
    const folderPaths = entries
        .map(extractEntryInfo)
        .filter(info => info?.type === "folder" && fileExists(info.path))
        .map(info => info.path);

    // Fetch all git branches in parallel (single shell call)
    const branchMap = getGitBranchesParallel(folderPaths);

    // Parse entries and filter out null values
    const items = entries
        .map(entry => parseEntry(entry, branchMap, dbPath))
        .filter(item => item !== null);

    return JSON.stringify({
        cache: { seconds: 5, loosereload: true },
        items,
    });
}
