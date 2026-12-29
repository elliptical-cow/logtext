export type DiagnosticSeverity = "Info" | "Warning" | "Error";

export type Diagnostic = {
  severity: DiagnosticSeverity;
  code: string;
  message: string;
  path?: string;
};

export type PageSummary = {
  path: string;
  title: string;
  key: string;
  exists: boolean;
  modifiedAt: number;
};

export type PageContent = {
  path: string;
  content: string;
  modifiedAt: string;
  contentHash: string;
};

export type SavePageResult =
  | {
      status: "saved";
      path: string;
      modifiedAt: string;
      contentHash: string;
    }
  | {
      status: "conflict";
      path: string;
      currentModifiedAt: string;
      currentContentHash: string;
      diskContent: string;
    };

export type BacklinkView = {
  sourceHash: string;
  sourcePath: string;
  sourceTitle: string;
  sourceHeadings: string[];
  blockMarkdown: string;
  lineNumbers: number[];
  lineStart: number;
};

export type PageView = {
  sourceHash: string;
  page: PageSummary;
  content: string;
  backlinks: BacklinkView[];
  diagnostics: Diagnostic[];
};

export type SearchResult = {
  path: string;
  title: string;
  line: number;
  excerpt: string;
};

export type TaskStatus = string;
export type TaskColorName = "red" | "yellow" | "green" | "blue" | "grey" | "orange" | "pink";
export type TaskStateColors = Record<string, TaskColorName>;
export type FolderColors = Record<string, TaskColorName>;

export type TaskOverviewGroupMode =
  | "status"
  | "priority"
  | "source"
  | "folder"
  | "linked-page"
  | "attribute";
export type TaskAttributeFilterMode = "has" | "missing";
export type PageSortMode =
  | "name-desc"
  | "name-asc"
  | "modified-desc"
  | "opened-desc";
export type ManualPageOrder = Record<string, string[]>;
export type ThemeMode = "light" | "dark";
export type SlashCommandSortMode = "alphabetical" | "frequency";

export type WorkspacePreferences = {
  journalFolder: string;
  mediaFolder: string;
  journalRightPaneContinuousScrolling: boolean;
  taskStates: TaskStatus[];
  taskStateColors: TaskStateColors;
  taskDoneSoundEnabled: boolean;
  defaultPageSort: PageSortMode;
  slashCommandSort: SlashCommandSortMode;
  themeMode: ThemeMode;
};

export type TaskOverviewConfig = {
  statusFilter: string;
  priorityFilter: string;
  textFilter: string;
  linkedPageFilter: string;
  attributeFilterName: string;
  attributeFilterMode: TaskAttributeFilterMode;
  attributeFilterValue: string;
  groupMode: TaskOverviewGroupMode;
  groupAttributeName: string;
};

export type BacklinkViewConfig = {
  openTasksOnly: boolean;
};

export type TaskLink = {
  target: string;
  label: string;
  resolvedPath: string | null;
  exists: boolean;
};

export type TaskAttribute = {
  line: number;
  name: string;
  value: string;
  inherited: boolean;
};

export type TaskItem = {
  sourceHash: string;
  path: string;
  title: string;
  line: number;
  status: TaskStatus;
  priority: string | null;
  sourceHeadings: string[];
  parentBlocks: string[];
  linkedPages: TaskLink[];
  attributes: TaskAttribute[];
  text: string;
  markdown: string;
};

export type SourceEdit = {
  from: number;
  before: string;
  after: string;
  beforeHash: string;
  afterHash: string;
};

export type UpdateTaskStatusResult = {
  edit: SourceEdit;
  task: TaskItem;
  previousStatusChangedAtSource: string | null;
  statusChangedAtSource: string;
};

export type UpdateTaskPriorityResult = {
  edit: SourceEdit;
  task: TaskItem;
};

export type ToggleCheckboxResult = {
  edit: SourceEdit;
  sourceHash: string;
  path: string;
  line: number;
  checked: boolean;
};

export type MediaCleanupCandidate = {
  path: string;
  sizeBytes: number;
};

export type MediaTrashFailure = {
  path: string;
  message: string;
};

export type MediaTrashResult = {
  movedPaths: string[];
  skippedPaths: string[];
  failures: MediaTrashFailure[];
};

export type WorkspaceHealthIssueKind =
  | "page-key-collision"
  | "missing-wiki-target"
  | "missing-media"
  | "unused-media"
  | "orphan-page";

export type WorkspaceHealthSeverity = "error" | "warning" | "info";

export type WorkspaceHealthIssue = {
  kind: WorkspaceHealthIssueKind;
  severity: WorkspaceHealthSeverity;
  path: string | null;
  line: number | null;
  target: string | null;
  message: string;
  context: string | null;
};

export type WorkspaceHealthReport = {
  issues: WorkspaceHealthIssue[];
};

export type WorkspaceState = {
  root: string;
  journalFolder: string;
  mediaFolder: string;
  journalRightPaneContinuousScrolling: boolean;
  pages: PageSummary[];
  folders: string[];
  diagnostics: Diagnostic[];
  taskStates: TaskStatus[];
  taskStateColors: TaskStateColors;
  taskDoneSoundEnabled: boolean;
  defaultPageSort: PageSortMode;
  folderPageSort: Record<string, PageSortMode>;
  manualPageOrder: ManualPageOrder;
  folderColors: FolderColors;
  expandedFolders: string[] | null;
  pageFavorites: string[];
  recentPages: string[];
  lastOpenedAt: Record<string, number>;
  navigationLayout: NavigationLayoutConfig;
  taskOverview: TaskOverviewConfig;
  backlinkView: BacklinkViewConfig;
  slashCommandSort: SlashCommandSortMode;
  slashCommandUsage: Record<string, number>;
  themeMode: ThemeMode;
  lastEditorPath: string | null;
  lastRightPanePath: string | null;
};

export type NavigationLayoutConfig = {
  quickAccessHeight: number;
  leftPaneVisible: boolean;
  middlePaneVisible: boolean;
  rightPaneVisible: boolean;
};

export type CreatePageResult = {
  page: PageSummary;
  pages: PageSummary[];
  folders: string[];
  diagnostics: Diagnostic[];
};

export type CreateFolderResult = {
  path: string;
  folders: string[];
};

export type FileOperationResult = {
  pages: PageSummary[];
  folders: string[];
  diagnostics: Diagnostic[];
  navigation: Pick<WorkspaceState,
    "journalFolder" | "folderPageSort" | "manualPageOrder" | "folderColors" |
    "expandedFolders" | "pageFavorites" | "recentPages" | "lastOpenedAt" |
    "lastEditorPath" | "lastRightPanePath"
  >;
  warning: { message: string; detail?: string } | null;
};

export type DeletePageResult = FileOperationResult & { deletedPath: string };

export type DeleteFolderResult = DeletePageResult & { deletedPagePaths: string[] };

type LinkUpdate = FileOperationResult & {
  oldPath: string;
  updatedLinkCount: number;
  rewrittenPaths: string[];
};

export type MovePageResult = LinkUpdate & { page: PageSummary };

export type RenamePageResult = MovePageResult;

export type RenameFolderResult = LinkUpdate & {
  newPath: string;
  renamedPageCount: number;
};
