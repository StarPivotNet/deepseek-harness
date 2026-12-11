/**
 * Shared path resolution and regular-file validation for model-facing read tools.
 * @module @deepseek-ai/dsh-tool-fs/src/read-target
 */

import type { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import { ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { ImageInputError } from './image-error.ts'
import type { CallFiles } from './exec-host.ts'

/**
 * Observe absence and require that `info` describes a regular file.
 * @param ctx - the plugin context that emits observation events.
 * @param target - the resolved target.
 * @param info - the target's stat result, or undefined when absent.
 * @param exec - the current tool execution, including the owning Agent and cancellation.
 * @returns the regular-file stat result.
 */
export function requireRegularReadTarget(
  ctx: Context,
  target: FsTarget,
  info: FsInfo | undefined,
  exec: ToolExecution,
): FsInfo {
  if (info === undefined) {
    ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
    throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND')
  }
  if (info.type !== 'file') {
    throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
  }
  return info
}

/**
 * Enforce a strict media-modality gate for the calling route. Resolves the
 * session's latest routed provider/model (request header config, then agent
 * options) and requires the exact resolved route to declare the modality
 * explicitly. An unknown capability refuses instead of relying on an adapter
 * failure after filesystem and attachment work.
 * @param ctx - the plugin context used to resolve the optional `llm` service.
 * @param exec - the tool-execution context supplying the calling agent.
 * @param requestedPath - the raw, not-yet-resolved path rendered in refusal messages.
 * @param modality - the input modality the exact route must declare.
 * @throws ToolContextUnavailableError when no Agent route or `llm` service is available.
 * @throws ImageInputError `MODEL_DOES_NOT_SUPPORT_IMAGES` when an image route does not declare image input;
 *   `read_video` reports that refusal as a plain tool error because its other failures are untyped too.
 */
export async function assertMediaCapableRoute(
  ctx: Context,
  exec: ToolExecution,
  requestedPath: string,
  modality: 'image' | 'video',
): Promise<void> {
  const noun = modality === 'image' ? 'an image' : 'a video'
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider
  const model = routed?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new ToolContextUnavailableError(`cannot read "${requestedPath}" as ${noun}: the current model route could not be resolved`)
  }
  const active = await llm.resolveModelInfo(provider, model, exec.signal)
  if (active.inputModalities === undefined || !active.inputModalities.includes(modality)) {
    const message = `cannot read "${requestedPath}" as ${noun}: model "${model}" does not declare ${modality} input; switch to ${noun}-capable model to read ${modality}s`
    throw modality === 'image' ? new ImageInputError(message, 'MODEL_DOES_NOT_SUPPORT_IMAGES') : new Error(message)
  }
}

/**
 * Resolve a model-supplied path, observe absence, and require a regular file.
 * @param ctx - the plugin context that emits observation events.
 * @param files - the files of the call's execution host.
 * @param exec - the current tool execution, including the owning Agent and cancellation.
 * @param requestedPath - the raw path supplied to the tool.
 * @returns the resolved target and its single stat result.
 */
export async function resolveRegularReadTarget(
  ctx: Context,
  files: CallFiles,
  exec: ToolExecution,
  requestedPath: string,
): Promise<{ target: FsTarget; info: FsInfo }> {
  const target = await files.fs.resolve(requestedPath, files.resolveOptions)
  const info = requireRegularReadTarget(ctx, target, await files.fs.stat(target, exec.signal), exec)
  return { target, info }
}
