// Main exports

// Re-exported from `chat/ai` for backwards compatibility.
// Prefer importing these from `chat/ai` in new code — that subpath is the
// home for every AI SDK helper (`toAiMessages`, `createChatTools`, etc.)
// and keeps the optional `ai` / `zod` peer deps out of bundles that don't
// import them.
export {
  /** @deprecated Import `AiAssistantMessage` from `chat/ai` instead. */
  type AiAssistantMessage,
  /** @deprecated Import `AiFilePart` from `chat/ai` instead. */
  type AiFilePart,
  /** @deprecated Import `AiImagePart` from `chat/ai` instead. */
  type AiImagePart,
  /** @deprecated Import `AiMessage` from `chat/ai` instead. */
  type AiMessage,
  /** @deprecated Import `AiMessagePart` from `chat/ai` instead. */
  type AiMessagePart,
  /** @deprecated Import `AiTextPart` from `chat/ai` instead. */
  type AiTextPart,
  /** @deprecated Import `AiUserMessage` from `chat/ai` instead. */
  type AiUserMessage,
  /** @deprecated Import `ToAiMessagesOptions` from `chat/ai` instead. */
  type ToAiMessagesOptions,
  /** @deprecated Import `toAiMessages` from `chat/ai` instead. */
  toAiMessages,
} from "./ai/messages";
export { attachmentToFile } from "./attachment";
export {
  ChannelImpl,
  deriveChannelId,
  type SerializedChannel,
} from "./channel";
export { Chat, type WebhookHandler } from "./chat";
export { runInHandlerWithoutConversation } from "./context";
export { fromFullStream } from "./from-full-stream";
export {
  HistoryApiImpl,
  type PromptEntry,
  toPromptEntries,
} from "./history";
export { mentionsBot } from "./mention";
export {
  Message,
  type MessageData,
  type SerializedMessage,
} from "./message";
export {
  /** @deprecated Use `ThreadHistoryCache` instead. */
  MessageHistoryCache,
  /** @deprecated Use `ThreadHistoryConfig` instead. */
  type MessageHistoryConfig,
} from "./message-history";
export type {
  AddTaskOptions,
  CompletePlanOptions,
  PlanContent,
  PlanModel,
  PlanModelTask,
  PlanTask,
  PlanTaskStatus,
  StartPlanOptions,
  UpdateTaskInput,
} from "./plan";
export { Plan } from "./plan";
export type {
  PostableObject,
  PostableObjectContext,
} from "./postable-object";
export { isPostableObject, POSTABLE_OBJECT } from "./postable-object";
export { reviver } from "./reviver";
export { StreamingMarkdownRenderer } from "./streaming-markdown";
export {
  StreamingPlan,
  type StreamingPlanData,
  type StreamingPlanOptions,
} from "./streaming-plan";
export { type SerializedThread, ThreadImpl } from "./thread";
export {
  ThreadHistoryCache,
  type ThreadHistoryConfig,
} from "./thread-history";

// Card builders - import then re-export to ensure values are properly exported
import {
  Actions as _Actions,
  Button as _Button,
  Card as _Card,
  CardLink as _CardLink,
  CardText as _CardText,
  Chart as _Chart,
  cardChildToFallbackText as _cardChildToFallbackText,
  Divider as _Divider,
  Field as _Field,
  Fields as _Fields,
  fromReactElement as _fromReactElement,
  Image as _Image,
  isCardElement as _isCardElement,
  LinkButton as _LinkButton,
  Section as _Section,
  Table as _Table,
} from "./cards";
import type {
  ActionsComponent,
  ButtonComponent,
  CardComponent,
  CardLinkComponent,
  ChartComponent,
  CheckboxesComponent,
  DateInputComponent,
  DividerComponent,
  ExternalSelectComponent,
  FieldComponent,
  FieldsComponent,
  ImageComponent,
  LinkButtonComponent,
  ModalComponent,
  MultiSelectComponent,
  NumberInputComponent,
  RadioSelectComponent,
  SectionComponent,
  SelectComponent,
  SelectOptionComponent,
  TextComponent,
  TextInputComponent,
} from "./jsx-runtime";
import {
  isJSX as _isJSX,
  toCardElement as _toCardElement,
  toModalElement as _toModalElement,
} from "./jsx-runtime";

// Cast to JSX-compatible overloaded types.
// The `as unknown as` is safe — JSX never calls these directly; the jsx factory handles resolution.
export const Actions = _Actions as unknown as ActionsComponent;
export const Button = _Button as unknown as ButtonComponent;
export const Card = _Card as unknown as CardComponent;
export const cardChildToFallbackText = _cardChildToFallbackText;
export const CardLink = _CardLink as unknown as CardLinkComponent;
export const CardText = _CardText as unknown as TextComponent;
export const Chart = _Chart as unknown as ChartComponent;
export const Divider = _Divider as unknown as DividerComponent;
export const Field = _Field as unknown as FieldComponent;
export const Fields = _Fields as unknown as FieldsComponent;
export const fromReactElement = _fromReactElement;
export const Image = _Image as unknown as ImageComponent;
export const isCardElement = _isCardElement;
export const isJSX = _isJSX;
export const LinkButton = _LinkButton as unknown as LinkButtonComponent;
export const Section = _Section as unknown as SectionComponent;
export const Table = _Table;
export const toCardElement = _toCardElement;
export const toModalElement = _toModalElement;

// Modal builders
import {
  Checkboxes as _Checkboxes,
  DateInput as _DateInput,
  ExternalSelect as _ExternalSelect,
  fromReactModalElement as _fromReactModalElement,
  isModalElement as _isModalElement,
  Modal as _Modal,
  MultiSelect as _MultiSelect,
  NumberInput as _NumberInput,
  RadioSelect as _RadioSelect,
  Select as _Select,
  SelectOption as _SelectOption,
  TextInput as _TextInput,
} from "./modals";
export const fromReactModalElement = _fromReactModalElement;
export const isModalElement = _isModalElement;
export const Checkboxes = _Checkboxes as unknown as CheckboxesComponent;
export const DateInput = _DateInput as unknown as DateInputComponent;
export const ExternalSelect =
  _ExternalSelect as unknown as ExternalSelectComponent;
export const Modal = _Modal as unknown as ModalComponent;
export const MultiSelect = _MultiSelect as unknown as MultiSelectComponent;
export const NumberInput = _NumberInput as unknown as NumberInputComponent;
export const RadioSelect = _RadioSelect as unknown as RadioSelectComponent;
export const Select = _Select as unknown as SelectComponent;
export const SelectOption = _SelectOption as unknown as SelectOptionComponent;
export const TextInput = _TextInput as unknown as TextInputComponent;

// Card types
export type {
  ActionsElement,
  ButtonElement,
  ButtonOptions,
  ButtonStyle,
  CardChild,
  CardElement,
  CardOptions,
  CardWidth,
  ChartDataPoint,
  ChartDefinition,
  ChartElement,
  ChartOptions,
  ChartSegment,
  ChartSeries,
  DividerElement,
  FieldElement,
  FieldsElement,
  ImageElement,
  LinkButtonElement,
  LinkButtonOptions,
  LinkElement,
  PieChartDefinition,
  SectionElement,
  SectionLayout,
  SectionOptions,
  SeriesChartDefinition,
  TableAlignment,
  TableElement,
  TableGridStyle,
  TableOptions,
  TableVerticalAlignment,
  TextColor,
  TextElement,
  TextOptions,
  TextStyle,
} from "./cards";
// Emoji utilities
export {
  convertEmojiPlaceholders,
  createEmoji,
  DEFAULT_EMOJI_MAP,
  defaultEmojiResolver,
  EmojiResolver,
  type EmojiValue,
  emoji,
  getEmoji,
} from "./emoji";
// JSX types
export type {
  ActionsComponent,
  ButtonComponent,
  ButtonProps,
  CardComponent,
  CardJSXElement,
  CardJSXProps,
  CardLinkComponent,
  CardLinkProps,
  CardProps,
  ChartComponent,
  ChartProps,
  ChatElement,
  CheckboxesComponent,
  CheckboxesProps,
  ContainerProps,
  DateInputComponent,
  DateInputProps,
  DividerComponent,
  DividerProps,
  ExternalSelectComponent,
  ExternalSelectProps,
  FieldComponent,
  FieldProps,
  FieldsComponent,
  ImageComponent,
  ImageProps,
  LinkButtonComponent,
  LinkButtonProps,
  ModalComponent,
  ModalProps,
  MultiSelectComponent,
  MultiSelectProps,
  NumberInputComponent,
  NumberInputProps,
  RadioSelectComponent,
  SectionComponent,
  SectionProps,
  SelectComponent,
  SelectOptionComponent,
  SelectOptionProps,
  SelectProps,
  TableProps,
  TextComponent,
  TextInputComponent,
  TextInputProps,
  TextProps,
} from "./jsx-runtime";
// Re-export mdast types for adapters
export type {
  Blockquote,
  Code,
  Content,
  Delete,
  Emphasis,
  InlineCode,
  Link,
  List,
  ListItem,
  Nodes,
  Paragraph,
  Root,
  Strong,
  Table as MdastTable,
  TableCell,
  TableRow,
  Text,
} from "./markdown";
// Markdown/AST utilities
export {
  // Format converter base class
  BaseFormatConverter,
  blockquote,
  chartElementToFallbackText,
  codeBlock,
  DEFAULT_MAX_INCOMING_PARSE_LENGTH,
  emphasis,
  // Types
  type FormatConverter,
  // Type guards for mdast nodes
  getNodeChildren,
  getNodeValue,
  inlineCode,
  isBlockquoteNode,
  isCodeNode,
  isDeleteNode,
  isEmphasisNode,
  isInlineCodeNode,
  isLinkNode,
  isListItemNode,
  isListNode,
  isParagraphNode,
  isStrongNode,
  isTableCellNode,
  isTableNode,
  isTableRowNode,
  isTextNode,
  link,
  type MarkdownConverter,
  markdownToPlainText,
  paragraph,
  // Parsing and stringifying
  parseMarkdown,
  root,
  type StringifyOptions,
  strikethrough,
  stringifyMarkdown,
  strong,
  tableElementToAscii,
  tableToAscii,
  // AST node builders
  text,
  toPlainText,
  walkAst,
} from "./markdown";
// Modal types
export type {
  CheckboxesElement,
  CheckboxesOptions,
  DateInputElement,
  DateInputOptions,
  ExternalSelectElement,
  ExternalSelectOptions,
  ModalChild,
  ModalElement,
  ModalOptions,
  MultiSelectElement,
  MultiSelectOptions,
  NumberInputElement,
  NumberInputOptions,
  RadioSelectElement,
  RadioSelectOptions,
  SelectElement,
  SelectOptionElement,
  SelectOptions,
  TextInputElement,
  TextInputOptions,
} from "./modals";
export type {
  ChatSpan,
  ChatSpanAttributes,
  ChatTelemetry,
  ChatTelemetryEvent,
} from "./telemetry";
// Types (Plan types are exported from ./plan, PostableObject types from ./postable-object)
export type {
  ActionEvent,
  ActionHandler,
  Adapter,
  AdapterPostableMessage,
  AgentSessionStatus,
  AgentSessionStoppedEvent,
  AgentSessionStoppedHandler,
  AgentSessionTitleChangedEvent,
  AgentSessionTitleChangedHandler,
  AppContextCanvasEntity,
  AppContextChangedEvent,
  AppContextChangedHandler,
  AppContextChannelEntity,
  AppContextEntity,
  AppContextEntityBase,
  AppContextListEntity,
  AppContextMessageEntity,
  AppContextUnknownEntity,
  AppendInput,
  AppendOptions,
  AppHomeOpenedEvent,
  AppHomeOpenedHandler,
  AssistantContextChangedEvent,
  AssistantContextChangedHandler,
  AssistantThreadStartedEvent,
  AssistantThreadStartedHandler,
  Attachment,
  Author,
  BlocksChunk,
  Channel,
  ChannelHistoryApi,
  ChannelInfo,
  ChannelVisibility,
  ChatConfig,
  ChatInstance,
  ConcurrencyConfig,
  ConcurrencyStrategy,
  CountQuery,
  CustomEmojiMap,
  DeleteTarget,
  DirectMessageHandler,
  DurationString,
  Emoji,
  EmojiFormats,
  EmojiMapConfig,
  EphemeralMessage,
  FetchDirection,
  FetchOptions,
  FetchResult,
  FileUpload,
  FormattedContent,
  HistoryApi,
  HistoryConfig,
  HistoryEntry,
  IdentityContext,
  IdentityResolver,
  InstallationAction,
  InstallationEvent,
  InstalledEvent,
  InstalledHandler,
  LinkPreview,
  ListQuery,
  ListThreadsOptions,
  ListThreadsResult,
  Lock,
  LockScope,
  LockScopeContext,
  Logger,
  LogLevel,
  MarkdownTextChunk,
  MemberJoinedChannelEvent,
  MemberJoinedChannelHandler,
  MentionHandler,
  MessageContext,
  MessageDeletedEvent,
  MessageDeletedHandler,
  MessageFilter,
  MessageHandler,
  MessageHandlerOptions,
  MessageMetadata,
  MessageSubject,
  MessageUpdatedHandler,
  ModalClearResponse,
  ModalCloseEvent,
  ModalCloseHandler,
  ModalCloseResponse,
  ModalErrorsResponse,
  ModalPushResponse,
  ModalResponse,
  ModalSubmitEvent,
  ModalSubmitHandler,
  ModalUpdateResponse,
  OptionsLoadEvent,
  OptionsLoadGroup,
  OptionsLoadHandler,
  OptionsLoadResult,
  PlanUpdateChunk,
  Postable,
  PostableAst,
  PostableCard,
  PostableMarkdown,
  PostableMessage,
  PostableRaw,
  PostEphemeralOptions,
  QueueEntry,
  RawMessage,
  ReactionEvent,
  ReactionHandler,
  ReactionOptions,
  ReasoningChunk,
  ScheduledMessage,
  SentMessage,
  SlashCommandEvent,
  SlashCommandHandler,
  StateAdapter,
  StreamChunk,
  StreamEvent,
  StreamMetadata,
  StreamOptions,
  SubscribedMessageHandler,
  TaskUpdateChunk,
  Thread,
  ThreadHistoryApi,
  ThreadInfo,
  ThreadSummary,
  TranscriptEntry,
  TranscriptRole,
  TranscriptsApi,
  TranscriptsConfig,
  TurnAbortSource,
  TypingOptions,
  UninstalledEvent,
  UninstalledHandler,
  UserHistoryApi,
  UserHistoryConfig,
  UserHistoryEntry,
  UserInfo,
  UserLookupOptions,
  WebhookOptions,
  WellKnownEmoji,
} from "./types";
// Errors and Logger
export {
  ChatError,
  ConsoleLogger,
  LockError,
  NotImplementedError,
  RateLimitError,
  THREAD_STATE_TTL_MS,
} from "./types";
