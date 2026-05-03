ObjC.import("Foundation");

const FILE_MANAGER = $.NSFileManager.defaultManager;
const HOME = ObjC.unwrap(
	$.NSProcessInfo.processInfo.environment.objectForKey("HOME")
);

// VS Code variants configuration (DRY principle)
const VS_CODE_VARIANTS = [
	["Code", `${HOME}/Library/Application Support/Code/User/globalStorage/state.vscdb`],
	["Code - Insiders", `${HOME}/Library/Application Support/Code - Insiders/User/globalStorage/state.vscdb`],
	["VSCodium", `${HOME}/Library/Application Support/VSCodium/User/globalStorage/state.vscdb`],
];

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

    // Create a script that outputs "path:branch" for each repo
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
 * Finds VS Code database path.
 * Optimized: Uses centralized VS_CODE_VARIANTS constant.
 */
function findVSCodeDB() {
	for (const [name, path] of VS_CODE_VARIANTS) {
		if (fileExists(path)) {
			return { dbPath: path, buildName: name };
		}
	}
	return null;
}

/**
 * Reads recent entries from VS Code SQLite database.
 * Optimized: Single try-catch block, optional chaining.
 */
function getRecentEntries(dbPath) {
    const query = `SELECT json_extract(value, '$.entries') FROM ItemTable WHERE key = 'history.recentlyOpenedPathsList';`;
	const result = runShell(`/usr/bin/sqlite3 "${dbPath}" "${query}"`);
    const storagePath = dbPath.replace(/state\.vscdb$/, "storage.json");

    if (!result) return getRecentEntriesFromStorage(storagePath);

	try {
        const trimmed = result.trim();
        if (!trimmed || trimmed.toLowerCase() === "null") {
            return getRecentEntriesFromStorage(storagePath);
        }
        const entries = JSON.parse(trimmed) || [];
        return entries.length ? entries : getRecentEntriesFromStorage(storagePath);
	} catch (e) {
        return getRecentEntriesFromStorage(storagePath);
	}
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
        const seen = new Set();
        const entries = [];

        const addEntry = (entry) => {
            const key = entry.folderUri || entry.fileUri || entry.workspace?.configPath;
            if (!key || seen.has(key)) return;
            seen.add(key);
            entries.push(entry);
        };

        const recentMenuItems = data.lastKnownMenubarData?.menus?.File?.items
            ?.find((item) => item.id === "submenuitem.MenubarRecentMenu")
            ?.submenu?.items || [];

        recentMenuItems.forEach((item) => {
            if (item.id === "openRecentFolder" && item.uri?.path) {
                addEntry({ folderUri: `file://${item.uri.path}` });
            } else if (item.id === "openRecentFile" && item.uri?.path) {
                addEntry({ fileUri: `file://${item.uri.path}` });
            }
        });

        (data.windowsState?.openedWindows || []).forEach((item) => {
            if (item?.folder) {
                addEntry({ folderUri: item.folder });
            }
        });

        if (data.windowsState?.lastActiveWindow?.folder) {
            addEntry({ folderUri: data.windowsState.lastActiveWindow.folder });
        }

        (data.backupWorkspaces?.folders || []).forEach((item) => {
            if (item?.folderUri) {
                addEntry({ folderUri: item.folderUri });
            }
        });

        return entries;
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
 * @returns {{path: string, type: string, name: string}|null}
 */
function extractEntryInfo(entry) {
	if (entry.folderUri) {
		const path = parseUri(entry.folderUri);
		return path ? { path, type: "folder", name: getBasename(path) } : null;
	}

	if (entry.workspace?.configPath) {
		const path = parseUri(entry.workspace.configPath);
		return path ? { path, type: "workspace", name: getBasename(path).replace(".code-workspace", "") } : null;
	}

	if (entry.fileUri) {
		const path = parseUri(entry.fileUri);
		return path ? { path, type: "file", name: getBasename(path) } : null;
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
 */
function parseEntry(entry, branchMap = {}) {
    const info = extractEntryInfo(entry);
    if (!info || !fileExists(info.path)) return null;

    const { path, type, name } = info;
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
        mods: {
            // ctrl: {
            // 	subtitle: "⌃ Remove from recent projects",
            // 	arg: `remove:${path}`,
            // },
            // "ctrl+shift": {
            // 	subtitle: "⌃⇧ Remove all recent projects",
            // 	arg: "remove:all",
            // },
        },
    };
}

/**
 * Main entry point for Alfred Script Filter.
 * Optimized: Uses createInfoItem, cleaner error handling.
 */
function run() {
    const vsCode = findVSCodeDB();

    if (!vsCode) {
        return JSON.stringify(createInfoItem(
            "VS Code not found",
            "Could not locate VS Code database"
        ));
    }

    const entries = getRecentEntries(vsCode.dbPath);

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
        .map(entry => parseEntry(entry, branchMap))
        .filter(item => item !== null);

    return JSON.stringify({
        cache: { seconds: 5, loosereload: true },
        items,
    });
}
