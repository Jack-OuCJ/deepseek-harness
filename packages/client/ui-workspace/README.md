---
description: "Shared Workspace browser and picker plugin for the dsh web client: grouped or flat session rows, the Edit workspace dialog, management actions, the slot-composed Session row actions, and directory picking."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-workspace

English | [中文](README.zh.md)

Desktop and Web interactions follow the [product analytics policy](../product-analytics/README.md).

## Summary

This package lets users browse grouped or flat Session lists, choose a Workspace for a new Session, and manage Workspaces and Sessions through add, edit (name and folders), reorder, search, fork, archive, and Workspace deletion. Client plugins extend the Session row menu and hover buttons through slot lists. Pending interactions show warning dots; subagent- and side-origin Sessions stay hidden. An idle, unarchived Session row with active scheduled tasks shows a clock mark; its hover card lists them. Canonically distinct paths remain separate Workspaces. Adding a Workspace or folder requires a composed directory picker.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use the sidebar to browse Workspaces and their Sessions, reorder them, and start new ones. Use the picker in the Session Intent hero to choose a Workspace for a new Session. **Search workspaces** appears above the list when the picker has at least two Workspaces. Opening with a mouse or keyboard focuses the field. On touch, tap the field to search. Every search term must match the displayed name, directory path, or Workspace id. Names also match fuzzily from word starts. Search ignores case, character width, and diacritics. Results rank name prefixes, name substrings, fuzzy names, then path or id substrings. Press Enter in the field to choose the first available result. Delete the search text to restore the full list. Escape closes the picker even when the field has text. The next opening starts with an empty query. The list shows up to six rows at once and scrolls to show the rest. **Add workspace** stays below the list when available. Picker entries that share a name also show the shortest trailing path that tells each apart, or the Workspace id when their main folders also match. Hovering shows the full path.

An open Workspace shows its first non-blank Sessions in list order up to a per-Workspace watermark, initially five. The watermark rises to cover the last Session within the first 50 that is running, has a running child, awaits the user, has an unread completion, or is open in the main view; a Session opened from search raises it to that Session at any position. The watermark is a row count that never falls on its own, so the rows stay visible after a run or notification ends; a reorder that moves a Session past the watermark hides it. In Projects, **Show N more sessions** counts all hidden Sessions, not just the next batch. Each click raises the watermark by five without the 50-row limit and reveals the rest when five or fewer remain. After the final batch, **Show less** resets the watermark. Folding a Workspace resets its watermark and those of its nested Workspaces; a reset watermark still covers the qualifying Sessions. The selected blank **New Session** is an extra row outside the watermark until its first prompt. Watermarks are not persisted; any unmount of the grouped tree resets them.

History rows without a stored title use the localized unnamed label (未命名 / Untitled), rather than a directory name. The current blank row remains New Session; other blank rows remain hidden. Rename drafts use the stored title, or start empty when unnamed; unnamed rows do not offer title copying.

**Mark as read / Mark as unread** in each Session menu saves shared reading state on the Host; archived Sessions read as read and offer neither. Unread reminders survive browser reloads while the Host runs, and reset on Host restart or plugin reload, appear alongside live activity, and do not imply successful completion. Window focus confirms natural unread content. Manual unread stays until the main view switches to the Session or an explicit read mark arrives, and automatic confirmation always waits for the content to arrive. See [Session status](../ui-session-status/README.md) for synchronization and lifetime limits.

The [macOS Dock badge](../../../apps/desktop/README.md#closing-the-window-and-quitting) counts unread Sessions in the default sidebar catalog, regardless of search, collapsed groups, or row limits. Blank, archived, subagent, and side Sessions are excluded. Plugins can register exclusions with `uiWorkspace.dockUnreadFilters.register`. Changing or removing a rule refreshes the count without changing sidebar unread marks. Browser clients do not publish a native badge.

Without hover, Workspace row actions appear only while the Workspace is expanded, Session More buttons stay visible, and search-result actions remain visible. Toolbar tooltips render outside the sidebar so its drawer animation does not crop them. Search and rename inputs use 16px text with a coarse pointer; a fine pointer keeps their compact sizes.

<a id="workspace-folders"></a>
### Workspaces and their folders

A Workspace is a named group of Sessions that owns one saved environment, the one its `defaultEnvironmentId` names. The resources of that environment are the Workspace's folders on the Host machine; the first is the main folder, where a new Session of the Workspace starts. The [Workspace registry](../../workspace/workspace/README.md) owns both records, and the [session environment plugin](../../session/session-environment/README.md) decides which folders a Session may write.

**Edit workspace…** in a Workspace row's menu opens a dialog with the Workspace's name and its **Folders**: one row per folder, with its name, its parent folder, and the full path on hover. A folder the Host reported unavailable, that is missing or not a folder, shows a warning triangle and an **Unavailable** tag in place of its parent folder; its **Set as main folder** is disabled, and it can still be removed. The first folder carries the **Main folder** tag when there are several, **Set as main folder** moves another folder to the first place, and the remove button is disabled on the only folder. **Add folder** opens the directory flow of the `workspace.dialogs.directoryFlow` hole and is absent while that hole is empty; an open flow closes when the hole's occupant goes away, and a folder picked twice is listed once. The menu item needs `workspace/rename` on that Workspace. The folder controls also need `workspace/updateEnvironment`, which the Host decides on the `global` resource because the request names an environment and no Workspace; without it the dialog lists the folders without controls, and until the Host has delivered the Workspace's environment it lists the Workspace's main folder alone.

**Save** writes only what changed and asks nothing: a changed name through `workspaces.rename`, then a changed folder list through `workspaces.updateEnvironment(project.defaultEnvironmentId, resources)`, which takes the complete list with the main folder first. A folder the environment stores keeps its resource, and **Add folder** adds a `{ kind: 'dir', path }` resource; the dialog offers no choice of kind. Workspaces are told apart by id, so the dialog accepts a name another Workspace has; only a blank name is refused. A name that stays is not written. A save the Host refuses keeps the dialog open until the next edit and explains the refusal in the reader's language, chosen by the Host's failure code: a folder that is missing or is not a folder, a Workspace that no longer exists, or a general failure. Once a listed folder carries the **Unavailable** tag, the first of these sentences names the tagged folders. Under a list the reader may change, a line says that folder changes apply to every Session of the Workspace, existing Sessions from their next turn. The name field follows the Workspace's name until the first name edit, and the list follows the environment until the first folder edit, so a change made elsewhere while the dialog is open is shown and never written back; after an edit, a save writes the edited value.

The Host watches no folder, so the dialog asks. A reader who may call `workspace/checkResources`, which the Host decides on the `global` resource like the folder write, asks about the saved folders through `workspaces.checkResources` when the dialog opens, when the saved list changes, and when the window regains focus. After a save the Host refused for its folders, the dialog asks about the edited list, so a folder added in the dialog is marked too; before that save an added folder is not asked about. The tags follow `workspaces.unavailableDirectories`, and a reader without that access sees none.

A blank Session stays in the folder it was created in. When a save gives the Workspace another main folder while the New Session page shows that Workspace's blank Session, the page opens the Workspace's blank Session for the new main folder, under the preset listed for the Session it replaces. The main folder is read from the environment list, which the save updates before the Workspace row follows.

### Reordering and view options

Grouped views show these sections in default order:

1. Pinned shows pinned Sessions.
2. Projects shows ordinary Workspaces.
3. Tasks shows Workspaces whose names start with `[Agent]`, grouped by date. Each Workspace keeps its full name.
4. Recent shows Sessions that do not belong to a Workspace. It starts collapsed. Without a saved preference, it expands when it contains the selected Session.

Click a section title to expand or collapse it. To reorder sections, press a title for 300 ms, then drag it. There is no separate drag handle. The browser remembers section order and expansion. Projects and Tasks stay visible even when empty. Empty Pinned and Recent sections are hidden without losing these preferences.

Projects and Tasks each remember their own grouping, sort order and archive filter. The single-list view removes Workspace and date headings only in the chosen section. In Projects, the list also includes Recent. Search and Pinned respect each Session’s section filter. In all views, each pinned Session appears only in Pinned. Unpinning returns it to the list that would otherwise show it, without changing Workspace membership.

**Last updated** sorts Session rows in each list by the latest user prompt or steer time, newest first. **Manual** uses the saved relative order, including positions for hidden archives. Pinned follows the Projects sort order in all views. Switching back to Last updated discards the manual layout. Entering Manual again freezes the current chronological order. The browser defaults to Last updated and remembers the selected mode across reloads.

Pinning moves the Session to the front of its saved orders without changing the selected mode. Unpinning leaves the saved positions unchanged. Dragging in Pinned reorders its rows within the complete flat order; dragging in a Workspace, Recent, or the flat Session list reorders rows only in that list. A successful reorder selects Manual. Manual orders retain hidden members.

In Manual, a fork from this browser is saved immediately above its source in the source's group and the flat order unless the fork already has a saved position. The fork appears among ordinary Sessions.

Missing pinned members prepend in pin-array order. Missing ordinary members append by recency, with missing archives last. Reconciliation stays in memory until a Session-order write saves the complete result. Archive filtering alone changes neither saved positions nor membership.

The selected blank **New Session** retains its provisional first slot and cannot be dragged; after its first prompt it becomes an ordinary draggable row, retaining that position in Manual or following its current timestamp in Last updated. A collapsed-group drag uses the target Session identity and keeps the source visible. Session display orders for real Workspaces, Recent, and the flat list are browser-local; Workspace group drag order remains Host-durable.

Every non-blank, unarchived Session row in the tree and the single list also drags its Session id as `application/x-dsh-session`, whether or not it can be reordered. The drag allows `copy`, plus `move` while the row can be reordered. When a drop target outside the list accepts the copy, the pending reorder is discarded.

### Workspace hierarchy

Hover over the Projects or Tasks header or focus it with the keyboard to reveal its view and add controls. On devices without hover, the header actions stay visible.

Select a directory to register it and open a Session. For a new Workspace, the sidebar uses the selected name without surrounding whitespace, even when a symbolic link points to a differently named directory. **Add task workspace** prefixes the new title with `[Agent]` if needed. **Add workspace** in Projects prefixes a directory name starting with `[Agent]` with `[Project]`. If several Workspaces share this main folder, the Host returns the first in registry order. If the returned Workspace belongs to the other section, choose another directory. Existing titles never change on adoption. Creating a Workspace or Session does not reopen a section you collapsed.

Tasks takes the date from the parent of the Workspace’s main folder if its name is a valid `YYYYMMDD` date. Otherwise, it uses the Workspace's creation date in the browser's time zone.

Tasks lists dates newest first. Today starts expanded; Yesterday and other dates start collapsed. Dates at least seven days old share Earlier. The browser remembers which date groups you expand or collapse. With Hide archived selected, Tasks hides Workspaces containing only archived Sessions and omits dates with no remaining Workspaces.

Right-click a date heading in Tasks, even when collapsed, and choose **Archive all workspaces and sessions**. Check the counts before confirming. They include pinned Sessions and rows not yet loaded, but exclude previous archives. The Host skips running Sessions and Workspaces whose name, main folder or unarchived membership changed since the preview. Archiving preserves files and Session history. For empty Workspaces, the browser saves the IDs in local viewing preferences and hides them under **Hide archived** until a Session arrives. Removing the Workspace clears its saved ID.

In View options, Group by defaults to WorkSpace, which lists Workspaces as siblings. Workspace Tree nests each Workspace under its nearest registered ancestor within the same section and date group, skipping main folders shared by several Workspaces even if the archive filter hides all but one. Each Workspace keeps its own Sessions and row actions. Child Workspaces appear before the parent's own Sessions.

Ancestors start expanded unless a saved collapsed state exists. A saved collapse also hides the current Session; ancestor folder icons stay highlighted when a descendant Workspace contains it. The browser remembers grouping and Workspace expansion across view changes. The single-list view stays flat.

Row fills and hit targets span the same width at every level; only the contents indent. Workspace dragging reorders siblings. Dropping on a descendant targets the nearest compatible ancestor, so you can drag past an expanded parent without collapsing it.

Hierarchy uses registered canonical paths only. It does not scan for projects or resolve symlink aliases. Nesting does not change Session working directories, logs, or Workspace membership. Deleting a parent Workspace leaves its child Workspaces registered under the next eligible ancestor, or at the root of their section or date group.

On devices without hover, expanded Workspace rows keep their menu and New Session controls visible, and archived search results keep the Unarchive control visible.

### Search

The search shortcut expands a closed sidebar, including a drawer that retains its wide content, before focusing the search field.

Search has its own row above the list, separate from View options and Add workspace. The field takes focus as soon as the sidebar opens, including from the rail. In the wide sidebar, the field and header spacing animate together over 180 ms unless reduced motion is enabled. Opening from the rail starts at the final spacing with a content fade-in. The browser does not save whether the field is expanded.

A non-blank query replaces the sections with one result list across accessible Workspaces. The shared [text search](../../util/text-search/README.md) immediately matches titles, Workspace names and Session IDs. After a 150 ms pause, a Host with a search index streams ranked matches in titles, user prompts, assistant responses, thinking and tool calls. The first page shows each batch as it arrives.

Metadata matches lead when two or more terms form a phrase in query order, followed by matches where every term is a whole word. Comparison ignores case, width and diacritics. Host hits come next, followed by partial-word metadata matches such as `missingDescription` for `missing script`, then fuzzy-only matches.

A body hit shows a highlighted excerpt of up to two lines instead of the Workspace label, even if the metadata also matches. The excerpt decodes JSON escapes in tool arguments. Titles omit leading Markdown heading, quote and list markers. The sidebar marks matching terms in titles and Workspace labels without regard to case. If the list has not loaded a title yet, a content hit uses the indexed title.

When Projects and Tasks use the same archive filter, the Host applies it before ranking. Otherwise, the Host includes archived Sessions and the sidebar filters each hit by its section. The list shows up to 20 rows at first. Scroll to the bottom or activate the trailing skeleton (**More**) to reveal another 20. When the cache runs out, the sidebar requests more hits (up to 100 by default), skipping all previously delivered Sessions, including hidden ones. **More** remains available even if a whole batch was filtered out and the Host has more hits.

A new query, a change to the Host archive filter or a change to the set it includes or excludes cancels the previous stream and starts another. Collapsing the sidebar cancels the stream and retry timer. Reopening it resumes the query. If the Host has no index, the sidebar keeps local hits and explains the limited scope only when none match. If a search fails, existing hits remain visible without a warning. An empty list then reports no matches.

While indexing, the sidebar keeps partial results visible and refreshes the current window after `searchRetryMs` (2 s by default), doubling the interval up to `searchRetryMaxMs` (30 s by default). Both are volatile Host `Config` fields. Refreshes start only after the browser receives both and stop when indexing ends, even if some logs are unreadable. Skeleton rows indicate pending results. A finished search has no status footer.

Choosing an unarchived result clears and collapses search, opens the Session, and scrolls its row into view. The sidebar expands the containing section, date group, and Workspace ancestors as needed, and shows more rows if necessary. Archived results offer Unarchive. Trying to open one explains the restriction. The sidebar keeps the query and does not navigate. Truncated titles leave space for the Unarchive button.

### Managing sessions

Hover over a Session to archive or restore it and pin or unpin it when permitted. Right-click the row, or focus it and press Shift+F10 or the Menu key, for the full menu. Without hover, non-blank Sessions keep More visible alongside trailing status icons and pending-interaction labels. Pinned rows show Unpin before More with the same spacing as Workspace actions; rows without unpin permission retain the static pin marker. Pin and archive remain available in More. Workspace row actions appear only while expanded. An open row menu keeps its action strip visible on either device type.

The Copy Session ID item is in the identification group of a Session row's context menu. It closes the menu and copies the complete ID directly, without opening a dialog. Clipboard success or failure appears in the global toast; a failed copy can be retried from the menu. Copying does not retain the Session, load its history, or call the Host.

The Session row's Rename action opens a dialog prefilled with the row's display title; confirming an unchanged title is deliberately allowed — it pins the current automatic title against regeneration. Double-clicking a title also opens Rename; for an unarchived Session, the preceding clicks open its conversation. When the browser or desktop shell does not deliver the click that activates an unfocused window to the page, the next click does not open Rename. Rename uses a temporary `workspaceOperation` reference and awaits its initial history opening. The row's Fork action reads ordinary cold history normally. When the Host reports that source migration is required, an app-wide Toast offers to open that Session; the action only navigates and does not retry fork. A successful fork uses the source's last completed turn and increments the inherited persisted title through Session Controller without retaining the child, opening its history, or changing selection. Workspace Delete opens a confirmation that explains what is kept. Success removes the Workspace from the sidebar. In grouped views, its unpinned Sessions move to Recent. Built-in menus use structured contributions; see [Session row actions](#session-row-actions).

Archive commits without a confirmation dialog for a quiet Session and retains the Session's account position. A Session with running work is the one case that asks first: the Host refuses the plain archive and names that work, and the sidebar opens a stop-and-archive dialog listing it by family — the turn in progress, running subagents, background jobs, scheduled reminders, each with its labels — with the restore path stated; confirming asks the Host to stop the work the way the stop button does and archives once the archive set is durable, while the stops settle in the background, and cancelling leaves the Session running and visible. View options control visibility through one explicit three-way choice: Hide archived (the default) hides archived Sessions, All conversations (show archived) includes them, and Archived only hides ordinary Sessions and drops Workspaces without an archived Session; in tree grouping, children of a hidden Workspace nest under the nearest eligible ancestor that is still shown. Visible archived rows are grayed and carry an accessible explanation that they cannot be opened until restored; Rename, Fork, and Unarchive remain available. A successful archive shows a notice with an undo action and — while archived rows are hidden — a "filter archived sessions" action that switches the filter to All conversations (show archived); a stop-and-archive shows the same notice under its own wording, and undo restores the Session without resuming the stopped work. Unarchive removes the archive mark without restoring a pin or changing the saved position. An empty list shows a centered glyph-over-text placeholder; the Archived-only view names its own emptiness (No archived sessions yet) and adds a View other sessions text action that switches the filter back to Hide archived.

Session rows show no update time; the hover card carries the relative time. A Session title wider than its row is clipped with an ellipsis at rest. Hovering the row scrolls the title to its far edge — the incremented title of a fork, for example — and reveals it without the ellipsis; leaving the row returns the title to its start.

The keyboard reference exposes New Session, Search sessions, Add workspace, Rename session, Fork session, Archive session, and Toggle read/unread. Desktop defaults use the platform's primary modifier, with Mod+K for search; Windows and macOS Web use the [shortcut service’s platform defaults](../shortcuts/README.md); Linux Web leaves these commands unbound until configured. Button tooltips and Session row menus display the effective bindings. Clicking a menu item targets that row; pressing its shortcut targets the main Session. Desktop and Windows/macOS Web rename use Mod+Alt+G, leaving Mod+Shift+R to browser reload. The navigation drawer allows these commands; other dialogs follow the command’s modal restrictions. Rename requires a nonblank main Conversation with no other modal obscuring it; a retained Session behind another main panel is unavailable. Other Windows and macOS Desktop bindings also execute from terminal input and modal dialogs; other environments follow the command's region and modal restrictions. Search and rename requests belong to this package; input drafts remain in the browser. The directory picker rejects another open while selection or Workspace adoption is pending. Fork captures the retained main-view Session, for which navigation has requested history opening, and keeps automatic migration. It uses the row action's Host operation to select its last completed turn, without loading older Client history. Missing or blank Sessions are unavailable; the Host rejects a source with no completed turn. A rejected shortcut fork preserves the current selection, displays a localized notification, and can be retried; unexpected failures also retain diagnostic logging. Its notification shares the frame-wide Workspace notice channel: only the latest notice remains visible, and removing the browsing region does not dismiss it.

Toggle read/unread uses Command+Shift+U on macOS and Control+Shift+U on Windows in both Desktop and Web. Linux leaves it unbound for customization. It targets the nonblank main Conversation, requires synchronized reading state and permission, and does not run behind another main panel or a modal. Menu actions target their own row. Successful and stale reading changes remain silent; only a failed write raises a toast.

### Pending interactions

Session rows render the runtime's live `pendingInteraction` classification: approvals report **Waiting for approval**, plan reviews report **Plan awaiting review**, and ordinary questions report **Waiting for answer**. While an interaction is pending, the row uses the shared warning dot and shows **Approval**, **Plan review**, or **Answer** at its trailing end; the full status and relative time remain in hover details. Pending interaction takes precedence over the shared ongoing loader, which takes precedence over unread reminders. A failed turn uses a red reminder; other ended turns, including cancellation, use green. Opening the Session or marking it read clears either reminder. Marking a Session unread preserves its title weight and any pending-interaction dot. Idle remains dot-free in the row and uses the shared idle dot in its hover details. The leading seat renders only while the row's primary status is idle — no pending interaction, no own or descendant activity, and no unviewed completion — so an occupant there never appears beside the row's own status dot. An archived row keeps that cell blank: it shows neither a status dot nor the seat, and its live status appears on the hover card only.

### Active Schedule markers

Grouped and flat Session rows show a clock mark when the Session has active scheduled tasks. It is an occupant of the row's `sidebar.session.row.leading` seat, so it renders only on a row whose primary status is idle and never beside the row's own status dot; an archived row keeps that cell blank, and a search result has no leading seat and shows no mark. It is not a button, has no tab stop, and a press on its area does not open the row. The mark's own read and the meaning of its active-task condition belong to [ui-schedule](../ui-schedule/README.md).

Workspace headers share one `workspace` context-menu target, declared by this package, between right-click and the ellipsis. **Edit workspace…** (action id `workspace.edit`, offered with `workspace/rename` access) opens the [Edit workspace dialog](#workspace-folders) and Delete opens its confirmation dialog; both recheck access before opening, and Delete also rechecks that the Workspace exists. Native directory reveal is contributed by [ui-open-in-app](../ui-open-in-app/README.md). The menu remains available for native and plugin actions when mutation permissions are absent. Opening it changes neither expansion nor Session selection.

Session rows share their existing action contributions across pointer, keyboard and touch input through [ui-context-menu](../ui-context-menu/README.md). The captured Session stays the target without changing selection; `sidebar.workspaces.session.menu.item` remains the component extension position. The shipped groups are Pin, Rename, Fork; Copy session ID and the optional native directory reveal; then Archive, with separators before Copy session ID and Archive. The Session Header's More menu also offers Copy session ID after the export actions; both entries copy the same id and show the same feedback.

-----

`ctx.uiWorkspace.openSession(target)` synchronously replaces the owned `mainView` reference and returns the main area to Conversation without waiting for `reference.ready`, so history loading renders inside the selected Session view. The target may be a known Session id or a durable direct-parent subagent address; an explicit address does not require a preloaded parent catalog. `openWorkspace(id, beforeOpen?, options?)` opens a Workspace blank only if no later navigation has superseded the request; New Session opens the same blank as Workspace reopening, so it returns to that blank's unsent draft. `editProject(workspaceId)` opens the [Edit workspace dialog](#workspace-folders) of one Workspace for another plugin; a Workspace the current Peer may not rename opens nothing. `forkSession(id, onCreated?, options?)` creates the child without navigating or superseding a pending navigation; `allowMigration` carries the caller's migration permission, and `atSeq` selects an exact inclusive cut. The optional synchronous preparation callback runs after the target is retained and only for a current Workspace request, so superseded requests do not move composer drafts. Navigation or owner disposal suppresses the late UI commit, not the underlying Session creation.

On hover-capable devices, resting the mouse on an unselected Session row for 180 ms can preload recent history without selecting the Session, marking it read or activating its Agent. The row needs both `session/follow` and `session/activate` access. Navigation skips blank, archived, already connected and migration-required Sessions. It holds one passive `sessionPreload` reference without facets, only in Client memory. Leaving or replacing the row, cancelling the pointer, or unloading the sidebar releases it, as does a 15-second timeout. Opening the Session acquires `mainView` before releasing the preload, so both share one history stream.

The `mainView` reference retains the `conversation` facet. When the main view leaves a non-blank, unarchived Session, navigation first retains it as a `recentViews` reference without facets, so its history stays loaded and returning to it needs no history request. Conversation assembly stops when no reference retains either `conversation` or `conversationCache`. A recent view that is running, awaits the user, or has an unread completion is always kept and does not count; up to `recentViewLimit` other recent views, 15 by default, are kept besides the main-view Session. `recentViewLimit` is a volatile field of the plugin's Host `Config`, set in its `cordis.yml` row and synced to the browser through [Client Modules](../modules/README.md#synced-plugin-configuration); a change takes effect without a page reload, releasing or keeping recent views by the new limit, and Sessions already released do not return. Until the browser receives a value, every counted recent view is kept. Beyond that the least recently left unpinned recent view is released first, then the least recently left pinned one; a released recent view returns only when the main view leaves that Session again. Returning a Session to the main view, removing or archiving it, or disposing the plugin releases its recent view.

Session and Workspace rows derive their affordances from the browser root's access Hooks: `useWorkspaceAccess` gates a Workspace's create, edit (`workspace/rename`), delete, and reorder verbs, and `useSessionAccess` gates a Session row's rename, fork, reorder drag, pin, archive, and unarchive verbs plus the search result's restore control. A refused verb is not rendered, while every Host request remains authoritative. The Edit workspace dialog reads `useRemoteAccess` for `workspace/updateEnvironment`, which names no Workspace. The Recent header offers no New Session, because it has no backing Workspace to start one in. Startup restoration retains its main reference without changing the selected panel or cancelling a later navigation. Archiving the main Session releases its reference and clears the main selection. Selection failure leaves a global panel visible. While the main view shows a subagent Session, its nearest listed non-subagent ancestor row appears selected. Session rows read `usePanelInfo` to suppress their selected appearance while a global panel is active; search and directory-picker focus alone do not leave that panel.

Navigation and startup restoration obtain the selected Session's projections from its `follow`; neither issues a separate projection refresh for that Session or its parent, except that restoring a saved blank first reloads that Session's projections, because listed values are cached hints that can lag its log after an unclean Host exit.

New Session, Workspace reopening, and explicit draft preparation name the first eligible blank in catalog order. A blank is eligible only when it was created in the Workspace's main folder: the first folder of its environment as the environment list holds it, or the Workspace row's path while that list does not hold the environment. A request that names a preset skips a blank whose listed preset is a different one, so a preset flow such as the creator entry does not take over another preset's draft; a request without a preset may name any eligible blank, which the Host switches to its default. A reused blank may keep the preset composition it was created with. Startup restoration names the saved blank when it was created in that folder; any other saved blank gives way to the blank a Workspace reopening names. The Host reuses the named blank under the requested preset, or under its default when the request names none, and creates another Session when the blank has started, left the Workspace, or is held by another writer; navigation opens the returned Session without trying other blanks. `startSession` with draft options, `openWorkspace`, and `connectWorkspace` accept `{ agentPreset }` for a flow that knows its preset before it starts, such as the creator entry; a connection joins the latest in-flight connection to its Workspace only when both request the same preset, so the latest request always reaches the Host. Startup restoration passes the preset the saved blank's log recorded, so the draft keeps that preset; when the Host reports the preset as missing (`agent-preset/not-found`) or failing to activate (`agent-preset/invalid`), restoration asks again without a preset and the draft continues under the Host default. Other failures abort the request: an explicit New Session or hero Workspace pick shows the failure as a transient notice quoting the Host's code and message (for example a preset that fails to mount) or, for a failure that is not a Host refusal, that failure's own message; a request a later navigation or owner disposal superseded raises no notice, and startup restoration reports only to the console. Released blanks retain their slash-command state when reused. Later navigation cancels a pending startup selection and prevents failed restoration from retrying on later catalog updates.

Once both Workspace and Session startup baselines are ready, an empty installation calls `workspaces.initializeDefault` and creates or reuses its blank Session. The composer becomes editable when that Session is selected; no message is submitted automatically. Later navigation or owner disposal prevents startup from selecting its result. Ineligible first use leaves the folder picker available without an error. Default Workspace creation failure shows a transient notice directing the user to Choose workspace, and is not retried until the next startup. Session creation failures use the ordinary restoration error handling. The registered Workspace remains available if Session creation or later submission fails.

The first-use directory name and its stored title are fixed, so neither follows the reader's language: `workspaces.initializeDefault` carries no names, and one installation keeps one on-disk path and one stored title across language switches. A Workspace still carrying that automatic title is labeled with the localized default name wherever this package shows it — sidebar rows and their hover card, search result meta, the hero picker menu, and the Edit workspace and delete dialogs — through the controller's `workspaceDisplayTitle`. The Edit workspace dialog is seeded with the label on screen and saves a title only when the field differs from both that label and the stored title, so saving the untouched name of such a Workspace writes no title and the row keeps following the language. The dialog accepts a title that another Workspace holds.

The package injects the Client `remoteAccess` service and provides the root standard Hook `useWorkspaceAccess(workspaceId, action)`, which answers whether the current Peer may call `action` on one Workspace resource, and `ctx.uiWorkspace.whenAccess(workspaceId, action, callback)`, which keeps the callback's effects installed while that answer is true, with the semantics of `ctx.remoteAccess.whenAccess`; snapshot semantics belong to [`dsh-api-remote-access`](../../api/remote-access/README.md#client-face).

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The package is one composition: both target slots are declared by other plugins, so `apply` uses `slots.inject()` to register for each declaration lifetime and re-register after a declaring slot is restored.

Use `ctx.uiWorkspace.sectionForWorkspace(workspace)` with the current Workspace from `ctx.workspaces.list` to get `projects` or `tasks`. The root-scoped inline list `sidebar.workspaces.section.menu.item` receives that `section` and a `close()` callback. Render a `MenuItemButton` and call `close()` on selection. The root-scoped inline list `sidebar.workspace.row.trailing` receives `workspaceId` for non-interactive icons after the Workspace title. Neither slot reserves space for missing contributions.

The browser entry declares three root-scoped `list` child seats on each Session row: `sidebar.session.row.leading`, `sidebar.session.row.trailing`, and `sidebar.session.row.hover`. All receive only `sessionId`, which occupants use to address their own data without creating a Session binding. A Session-scoped seat would activate and retain every listed Session.

The leading seat occupies the status cell only while the row's primary status is idle and leaves archived rows blank. The trailing seat accepts non-interactive icons in ascending `order`, after the pending-interaction label and before the pin marker. Search results also display these icons after the title, including for archived Sessions. Blank rows omit the trailing seat; an empty seat adds no spacing. The hover seat mounts only while the row's hover card is open.

On hover-capable devices, hovering a Session row, giving keyboard focus to the row or its actions, or opening its menu replaces the pending-interaction label, trailing icons, and pin marker with action buttons. A pointer click does not keep the buttons visible after the pointer leaves. Built-in Session and Workspace row action buttons use 24px click targets with compensated margins that retain their compact layout footprint and icon positions. Both row types render the shared `contextMenu.button` Factory with a captured target, a localized label, and `size: 'row'`, which gives the menu trigger the same row geometry. The browser passes its standard `renderFactorySlot` through grouped and flat lists, while each row passes one opener id to its gesture trigger and its button and keeps its action strip visible and suppresses its hover card only while `ctx.contextMenus.opener` holds that id; a menu for the same Session or Workspace opened from another surface leaves the row unchanged.

Session rows accept Tab focus and open with unmodified Enter or Space; Tab also reaches their action buttons, while modified keys remain available to global shortcuts.

Client callers can pass `prompt`, `whenDraftExists`, and `clearPreviousDraft` in the second argument to `uiWorkspace.startSession`. A prompt is plain text; structured drafts are handled internally during restoration and Workspace transfer. An empty draft adopts the prompt. When the target already has text or attachments, `whenDraftExists: 'keep'` (the default) preserves them, `'replace'` replaces only the target Session's text and inline references with the prompt or clears them without one, and `'append'` adds the prompt as new paragraphs after the existing text; attachments stay in every case. `clearPreviousDraft: true` acts as `'replace'` only when `whenDraftExists` is omitted. Option values are captured before asynchronous creation and applied to the exact retained binding before navigation commits. Superseded navigation does not write content; a submission-blocked input refuses preparation and keeps the previous selection. Calls with or without options open the blank Session chosen as described above, so New Session returns to its unsent draft. [ui-conversation](../ui-conversation/README.md) describes the input owner's draft persistence and restoration flow.

### The directory-flow hole

Each registration declares a **directory-flow child hole** (`single` kind: `conversation.hero.workspace.directoryFlow` / `sidebar.workspaces.directoryFlow`), the `workspace.picker` Factory declares `workspace.picker.directoryFlow`, and the Edit workspace dialog entry declares `workspace.dialogs.directoryFlow`; the composed picker package's client half fills all four with its picking interaction — the `-native` backend's renderless OS-chooser driver, an in-app browsing dialog under a `-browse` composition. The flat **Add workspace...** action and the dialog's **Add folder** render only while their surface's hole is occupied; an empty hole means the composition has no picking affordance. The sidebar Add workspace action preserves an existing blank Session and its draft. This package owns the trigger and the adoption: the occupant reports one picked path per open through the hole's owner conversation (`open`/`busy`/`onPicked`/`onCancel`/`onError`), and the owner adopts it through the object layer, selecting the committed Workspace only after its list projection has refreshed. The dialog's hole instead adds the picked path to the folder list being edited.

The Edit workspace dialog is the `shell.overlay` entry `workspace.edit-project`, which answers one request at a time; a later request replaces an open dialog. The Workspace row menu and `ctx.uiWorkspace.editProject` set that request. The entry reads the environments from `ctx.workspaces.environments` through its own injected hook, not through a root standard Hook.

### Header actions

In the wide sidebar, the Projects header renders the root-scoped `sidebar.workspaces.header.action` list after **Add workspace**. The list is independent of the directory picker and lets a plugin offer another route, such as a folder on another machine. No release package registers an entry. An entry owns its dialogs and renders one shared `Button` with a 16px icon, an `aria-label` and a shared `Tooltip` below it. The header supplies its own button styles. The list is absent without registrations and takes no room when all entries render nothing. Search results hide the Projects section; the rail omits the list entirely.

`WorkspaceHeaderActionOwnerProps` provides `busy` and `addWorkspace(path)`. Disable the button while the directory flow is open or a directory is being adopted. The plugin supplies an existing directory on this machine, independent of the last section picked. The Host creates or reuses a Workspace. The sidebar requests a new Session in it without clearing an existing blank Session’s draft. The promise resolves to true after this request and never rejects. It resolves to false without changes when another interaction is in progress or the browser is unmounted. If the Host refuses the directory, the promise resolves to false and the folder-error dialog omits **Choose again**.

### The reusable Workspace picker

Another plugin renders the hero's Workspace picker through the root-scoped `workspace.picker` Component Factory instead of importing this package's component. Its caller input, the type `WorkspacePickerInput` from `ui-workspace/client`, is the hero's owner props: `open`, `anchorRef`, `selectedId`, `onPick`, and `onClose`. The caller owns the anchor control, the open state, and what a pick means, and closes the menu in `onPick`. An occurrence lists the existing Workspaces and, while a directory-picker package occupies `workspace.picker.directoryFlow`, **Add workspace...**, which runs that flow, calls `workspaces.create({ path })`, and passes the new Workspace id to `onPick`; adoption failures stay in this package's folder-error dialog. The definition and its hole are registered directly in `apply`, because they depend on no other declaration, and leave with this plugin.

A caller needs only the standard `renderFactorySlot` prop that every registered component receives and the type-only `ui-workspace/client` import that loads the Factory declaration; its own registration declares nothing for the call. Without ui-workspace the call renders its optional `fallback`. The menu portals to the document body and positions against `anchorRef`, above a primitives `Modal`, so an occurrence may render inside the caller's dialog.

```tsx
import { useRef, useState } from 'react'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

function WorkspaceField({ label, renderFactorySlot }: PropsRenderFactories & { label: string }) {
  const anchorRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [workspaceId, setWorkspaceId] = useState<WorkspaceId | undefined>(undefined)
  return (
    <>
      <button ref={anchorRef} type="button" onClick={() => { setOpen(value => !value) }}>{label}</button>
      {renderFactorySlot('workspace.picker', {
        open,
        anchorRef,
        selectedId: workspaceId,
        onPick: (picked) => {
          setOpen(false)
          setWorkspaceId(picked)
        },
        onClose: () => { setOpen(false) },
      })}
    </>
  )
}
```

### Session row actions

Built-in Session menu actions register structured contributions through `ctx.contextMenus`: pin (100), rename (200), read/unread (250), fork (300), copy ID (450), and archive (600). Native directory reveal belongs to ui-open-in-app (500). Rename, read/unread, fork, and archive associate existing command IDs for live shortcut display; clicks retain their captured Session and invoke the existing business callback. Pin and archive also retain their hover-button Slot entries.

The legacy `sidebar.workspaces.session.menu.item` Slot remains for external React entries. It receives `sessionId`, `displayTitle`, and `useMenuOpenState` for dismissal. Legacy entries retain their own order and render together before Archive; their priority no longer replaces built-in data actions. New contributions use the [menu service](../ui-context-menu/README.md). Built-in visibility tracks permissions and pin/archive membership while open; the reading action also tracks reminders and synchronization readiness. Dialogs and notices remain frame-wide overlays.

The existing notice overlay dispatches `workspace.toast` by notice kind. Keyed registrations inject localized display mappings and their own actions; only archive notices subscribe to the viewing filter. They render the package-local `workspace.toast.content` Factory, which reuses the Toast primitive once for all presentations. The existing notice state, display sequence, latest-notice replacement, and dismissal remain shared; locale or filter changes do not restart the same notice's timer.

#### Packaged client plugin

Declare `ui-workspace`, `ui-slots`, `ui-renderer`, `client-locale`, and `ui-primitives` as browser/type development dependencies according to the Client dependency policy. The type-only `ui-workspace/client` import loads this package's `SlotMap` declaration; without it, an independently compiled plugin does not know the slot keys. Keep the Component at module scope and own visible copy in the contributing package's locale namespace.

```tsx
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace, LocaleDictOf, PropsLocale, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import { exportSession } from './export-session.ts'

const NS = 'acme.sessionActions'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'acme.sessionActions': 'export'
  }
}

const en: LocaleDictOf<typeof NS> = { export: 'Export {title}' }
const zh: LocaleDictOf<typeof NS> = { export: '导出 {title}' }

interface ExportRowInjected {
  exportSession: (sessionId: SessionId) => void
}

type ExportRowProps =
  PropsRuntime<'sidebar.workspaces.session.menu.item'>
  & PropsLocale<typeof NS>
  & InjectFace<ExportRowInjected>

function ExportRow({ sessionId, displayTitle, useMenuOpenState, exportSession, t }: ExportRowProps) {
  const [, setMenuOpen] = useMenuOpenState()
  return (
    <MenuItemButton separatorBefore onSelect={() => { setMenuOpen(false); exportSession(sessionId) }}>
      {t('export', { title: displayTitle })}
    </MenuItemButton>
  )
}

export const inject = ['slots', 'locale']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'acme-session-actions: dictionaries')

  // Order 500 places the row after the shipped Archive (400); `separatorBefore` opens the plugin group.
  ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.menu.item',
    id: 'acme.export-session',
    order: 500,
    locale: NS,
    inject: (): ExportRowInjected => ({ exportSession }),
  }, ExportRow))
}
```

`ctx.slots.inject()` is required even if the owner is normally present: it waits for the declaration, removes the contribution when that declaration collapses, and registers it again after restoration. The registration's `inject` factory may close over the plugin's declared Cordis services; the Component receives only the projected data and callbacks. A hover button registers into `sidebar.workspaces.session.row.action` the same way and renders one icon button.

#### Dynamic client package

A dynamically loaded browser half follows the same component contract; which modules it can reach depends on its lane. A Module Loader package (`factory(require)`, as in the real Loader/Web fixture) gets `@deepseek-ai/dsh-client-ui-primitives` as an implicit baseline external: resolve `MenuItemButton` through the loader's `require`, do not list the primitive as a runtime dependency or bundle another copy, and declare a development dependency only when source compilation needs its types. A `cordis-client-runner` closure (the audience of the generated Client Slot catalog) cannot import anything: it renders its own `role="menuitem"` `<button>` with `React.createElement`, styles it through `styles.insert`, and dismisses the menu through the same `useMenuOpenState` hook, as the catalog's example shows.

### View state

Workspace and Session rows are 32px high and share a 16px leading cell and 6px label gap, with 8px trailing padding. Grouped Session rows, flat lists, and search results use 2px row gaps; Workspace groups retain 4px gaps. Action centers are 28px apart, leaving 4px between their 24px targets. Built-in row action glyphs are 14px, with 14px between their SVG boxes. The pending-interaction label has a -1px end margin, and the Workspace heading label has a -1px left offset. Session insertion markers compensate for the transparent side borders without moving row content. Session titles leave 12px before the resting details and 14px between the title area and the first action SVG box.

Once the Workspace baseline is ready, the browser prunes expansion and Session-order records for removed Workspaces. It keeps the records for Recent and the flat list. `WorkspaceView.sessionIds` supplies real-Workspace membership, not Session display order. View actions receive complete account orders, never filtered rows. A new member without a Session summary waits for that summary, while a saved position survives a temporarily missing summary. Archive visibility is applied only when deriving rows. Pin and drag writes save complete orders; ordinary derivation does not write them. The selected blank Session remains an explicit position write, including during Workspace reconnection, when other saved members are retained until the baseline establishes membership. Ordering remains mounted while the sidebar is a rail or search replaces its body. Last updated derives from current summaries without reading saved positions; equal timestamps use Session ids as a stable tie-break.

The sidebar hides durable summaries with `origin: 'subagent'` or `origin: 'side'`. When the main view shows such a Session, the selected row is its nearest listed ancestor, reached through `parentId` across subagent creators and side sources. A visible ordinary row shows the shared ongoing loader from running direct children in its loaded parent catalog, never from summary lineage. Child activity uses the latest UI status, falling back to the Session summary until that status is known.

Row motion belongs to [AnimatedRows](../ui-primitives/src/client/AnimatedRows.tsx). It measures keyed rows before and after React commits that change their membership or order, and uses native movement and opacity animations. Removed rows fade as inert copies in a clipped overlay beside the list; they do not delay React unmounting or extend the scroll range. Initial loading, drag commits, overflow expansion, and view-option changes settle immediately. The animator has no layout observers or polling and does not measure content-only updates or scrolling.

Native Workspace and Session drags use an inert offscreen copy for their preview, with the row's dimensions and indentation over the themed sidebar fill. The rows explicitly request `--dsh-sidebar-row-padding`, `--dsh-sidebar-label-gap`, and `--dsh-sidebar-paint-inset`; the preview copies their computed values, while the computed leading padding preserves Workspace tree indentation. [useRowDragPreview](../ui-primitives/src/client/useRowDragPreview.ts) removes the copy on drag end, replacement, or row unmount. The preview does not change the source row's background or drag-and-drop handlers. If the browser rejects a custom drag image, the copy is removed and native dragging continues.

All sections in grouped views share the vertical scroller marked `data-sidebar-list-area`. Its `data-sidebar-sections` marker identifies native section support even in flat, search and rail views. A Workspace row's `data-workspace-running` reports activity in the Workspace and its descendants in the same tree, excluding Sessions moved to Pinned or hidden by the filter. The `data-sidebar-search-row` stays above the scroller, so scrolling the list does not move search. The Projects header in grouped views carries `data-sidebar-workspace-header` and scrolls with the other section headers.

The wide browser is at most one sidebar viewport tall (`100cqh`). While search is expanded it holds that height even with few or no results, keeping the 36px toolbar in place. Its centered 32px search field matches the New Session button’s width. The list reserves a stable scrollbar gutter 2px from the sidebar edge and pads rows back to the sidebar’s inline padding. The thumb fades when the sidebar sets `data-sidebar-scrollbar-quiet`; collapsing the sidebar skips the transition.

Section expansion and collapse take 180 ms. The sidebar skips that animation when the browser requests reduced motion.

In wide layout, `useSectionScroller().bindScrollerRef` registers the list for wheel scrolling after the sidebar viewport reaches the bottom. A scroll-state container query prevents native list scrolling until then. The nearest size and scroll-state containers must remain the ones supplied by ui-sidebar. Overlays inside the sidebar viewport use portals because the size container bounds `position: fixed` descendants.

### Hover cards

Workspace and Session hover cards copy the value their row clips: activating a Workspace card writes its full directory path, while activating a non-blank Session card writes its full display title. A provisional blank New Session card remains read-only because its localized label is a placeholder rather than session content. A Session card, including a blank New Session card, shows its working directory below the title, abbreviating a POSIX home prefix as `~`, and omits that line when the Host reports no directory or an empty one. A Session card also renders its `sidebar.session.row.hover` seat between the relative time and the trailing status lines whenever the card is open, independent of the row's own state. The first Workspace or Session card in a physical list waits 800ms; after a card is displayed, moving to another Workspace or Session in the same list replaces it immediately. The list and its active portaled card form one pointer interaction: entering the card to read or copy preserves immediate handoff to a neighboring Workspace or Session. After the pointer leaves both, the shared dwell resets when the active card closes through its existing pointer-grace and close lifecycle, with no separate group timer. Leaving a list with no active card resets the dwell immediately. Small action tooltips coexist with the right-side hover card; pin, archive, Workspace new-session, and search-result unarchive tooltips use portals to stay above it. Hovering actions preserves the card; opening the row menu or starting a Session drag dismisses it. A search result shows the same Session hover card as its list row, including the `sidebar.session.row.hover` seat; an untitled result copies nothing.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

These pages cover the sidebar host, the hero surface, and the picking backends.

- [ui-sidebar](../ui-sidebar/README.md) — the sidebar shell hosting the `sidebar.workspaces` hole.
- [ui-conversation](../ui-conversation/README.md) — the chat surface hosting the Session Intent hero's picker hole.
- [directory-picker-native](../../host/directory-picker-native/README.md) — the OS-chooser backend filling the directory-flow hole.
- [Workspace Controller](../../api/workspace-controller/README.md) — the Host mutations and framework-neutral Client projection that own Workspaces, membership, and Workspace group order.

-----

The client `workspace/archive-notice` waterfall supplies localized follow-up text and tone for the existing archive notice. `workspace/archive-followup-failed` replaces that notice after an admitted background operation fails, and `workspace/archive-followup-settled` returns to the plain notice when an announced follow-up ended without acting; both preserve undo and the archive filter action. Archive all sessions shows only its count and then emits `workspace/sessions-archived` with the archived ids; a listener reports per-Session follow-up failures through `workspace/archive-followup-failed`.

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits cover search, navigation, archival, fork placement, Workspace folders, and folder selection.

- **No fuzzy content search or event deep links** — the content backend matches every term as a case-folded substring and quoted words as one phrase, and selecting a result opens the Session rather than the matching event.
- **A new Session can appear under Recent briefly** — the Host announces a Session it creates in a Workspace before the Workspace membership change, and the two streams reach the Client in either order, so a fork or new Session can show under Recent until its membership arrives. A fork row can likewise appear at the end of its group before this browser saves its position.
- **No Session deletion** — sessions can be archived but never deleted; archived rows stay recoverable in place through the archived view filter and the search results' unarchive action, and Workspace registration deletion does not delete Sessions.
- **Pending user interaction is not aggregated into collapsed groups** — a waiting row inside a collapsed group lights no group-header indicator and becomes visible only after that group is expanded.
- **Tree keyboard navigation is incomplete** — Workspace and search-result rows do not accept Tab focus, and the browser tree does not implement arrow-key navigation.
- **Only the working folder is browsable** — the file tree, `@` file references, turn changes, and the Git panel show the Session's working folder only; the [Session panel](../ui-session-panel/README.md) names the folder the Session was created in and lists the Workspace's other folders behind it, without their contents.
- **A Workspace's folders are on the Host machine** — the Edit workspace dialog adds no folder of another machine.
- **Folder availability is asked, not watched** — an **Unavailable** tag reflects the Host's latest answer; a folder deleted or put back while the dialog stays in front keeps its state until the window regains focus or a save is refused.
- **A New Session page that moves to another main folder starts an empty draft** — text typed on the page before the save stays with the blank Session of the previous main folder, which the sidebar hides; it returns when that folder is the main folder again.
- **Native folder selection depends on the local Host carrier** — under the `-native` composition, in-process or remote browser deployments cannot open a local operating-system dialog; remote-capable picking is the `-browse` composition's in-app flow.
- **Header actions have no collapsed form** — the collapsed sidebar shows the **Add workspace** button alone, so an action a package registered for the header is reachable only in the wide sidebar.
- **Header space is limited** — additional actions take 28px each plus a 4px gap. The section label shortens to an ellipsis when space is tight; the header has no overflow menu.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
