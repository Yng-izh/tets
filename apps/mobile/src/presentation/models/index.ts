/**
 * `apps/mobile/src/presentation/models` 公开入口（W14-03 子项 A + B）。
 *
 * 渲染层只从这里取：屏幕组件、ViewModel（reducer / 选择器 / 视图类型）、局部 testID 表。
 * 领域真源（手风琴 / 托管 Key / 协议判定）仍只在 `src/features/models`，本目录不复制第二份。
 */
export { ModelsScreen, type ModelsScreenProps } from './ModelsScreen.js'
export { MODELS_IDS, modelsRowId } from './modelsTestIds.js'
export {
  createGatewayIssueManagedKey,
  createModelsRuntimeDeps,
  isAlignWired,
  isProbeWired,
  runModelsAlign,
  runModelsConfirm,
  runModelsHydrate,
  runModelsProbe,
  type ConfirmOutcome,
  type SaveSourceInput,
  type SaveSourceResult,
  type SavedSelectionLike,
  type AuthSnapshotLike,
  type IssueManagedKeyResult,
  type ModelsContainerLike,
  type ModelsDispatch,
  type ModelsRuntimeDeps,
  type RunModelsAlignOutcome,
  type RunModelsProbeOutcome,
} from './modelsRuntime.js'
export {
  IDLE_PROBE,
  MODELS_ROW_ORDER,
  alignmentStatusKeyOf,
  alignmentViewOf,
  createModelsState,
  modelsRowViews,
  modelsScreenView,
  probeDecisionOf,
  protocolLabelKeyOf,
  protocolViewOf,
  reduceModels,
  rowLabelKeyOf,
  type AlignmentStatusKey,
  type AlignmentView,
  type ModelsEvent,
  type ModelsHint,
  type ModelsRowView,
  type ModelsScreenView,
  type ModelsState,
  type ProbeState,
  type ProtocolLabelKey,
  type ProtocolView,
} from './modelsViewModel.js'
