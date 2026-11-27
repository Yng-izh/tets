/**
 * F04 models —— 模块唯一公开入口（D01：外部只能从这里 import）。
 *
 * 公开能力：`listSources` / `probe` / `select` / `resolveCapabilities`（+ 当前选择读取）。
 * 数据归属见 README.md：渠道事实与能力矩阵归 `providers.ts` / `config/`，凭证真值归安全存储，
 * 本模块只拥有「当前选择」这一份事实和四个判定规则。
 */
export { ModelsError, type ModelsErrorCode } from './domain/errors.js'
export type { ModelSelection, SourceFacts, SourceId } from './domain/sourceFacts.js'
export type {
  CredentialsPort,
  ModelsDeps,
  ProbeRequest,
  ProbeTransportPort,
  ProbeTransportResult,
  ProviderCatalogPort,
  SelectionStorePort,
} from './ports/index.js'
export { createModelsFake, type ModelsFake } from './ports/fake.js'
export { listSources, type SourceSummary } from './application/listSources.js'
export { probe, type ProbeInput, type ProbeOutcome } from './application/probe.js'
export { currentSelection, select, type SelectInput } from './application/select.js'
export {
  capabilityOf,
  resolveCapabilities,
  type CapabilitySnapshot,
} from './application/resolveCapabilities.js'
export { resolveTarget, type ResolvedTarget, type TargetRequest } from './application/target.js'
