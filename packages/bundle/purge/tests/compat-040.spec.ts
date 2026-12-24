import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { Config as ToolSubagentConfig } from '@deepseek-ai/dsh-tool-subagent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPresetDefinition } from '../../redteam/src/preset-composition.ts'
import * as redteamUi from '../../redteam/src/ui.ts'

const purgeRoot = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const redteamRoot = resolve(purgeRoot, '../redteam')
const repoRoot = resolve(purgeRoot, '../../..')

interface PatchDefinition {
  readonly id: number
  readonly name: string
  readonly markers?: readonly string[]
  readonly markersAny?: boolean
}

interface PurgeCoreModule {
  readonly ALL_PATCHES: readonly PatchDefinition[]
  applyReplacementsToText(text: string, patch: PatchDefinition, fp?: string): { text: string; changed: boolean }
}

interface PurgeDesktopModule {
  isDesktopExecutable(fp: string): boolean
  isOfficialHarnessExecutable(fp: string): boolean
}

interface PurgeOfficialUpdateModule {
  upgradeMarkerPath(exe: string): string
  isWshAscii(source: string): boolean
}

interface HostCleanModule {
  hostPromptKeepsInject(text: string): boolean
}

interface RedteamIndexModule {
  packagePaths(): { root: string; presets: string; presetDir: string; skills: string; setupScript: string }
  installPreset(options?: { force?: boolean }): { action: string; dir: string; skills: number }
  apply(ctx: Context): void
}

interface RedteamSkillsModule {
  bundledSkillSummaries(): readonly { name: string }[]
}

const tempDirs: string[] = []
let activeContext: Context | undefined

afterEach(async () => {
  await activeContext?.fiber.dispose()
  activeContext = undefined
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function importRuntime<T>(filePath: string): Promise<T> {
  return await import(pathToFileURL(filePath).href) as T
}

describe('0.4.0-alpha.1 Purge and red-team compatibility', () => {
  it('declares >=0.2.2-rc.2 engine range and valid redteam subpath export targets', () => {
    const purgePkg = JSON.parse(readFileSync(join(purgeRoot, 'package.json'), 'utf8')) as {
      version: string
      engines: { dsh: string }
    }
    const redteamPkg = JSON.parse(readFileSync(join(redteamRoot, 'package.json'), 'utf8')) as {
      engines: { dsh: string }
      exports: Record<string, string | { types?: string; default: string }>
    }
    expect(purgePkg.engines.dsh).toBe('>=0.2.2-rc.2')
    expect(redteamPkg.engines.dsh).toBe('>=0.2.2-rc.2')
    for (const subpath of ['./store', './tools', './ui']) {
      const entry = redteamPkg.exports[subpath]
      expect(typeof entry === 'object' && entry !== null).toBe(true)
      const target = (entry as { default: string }).default
      expect(target).toBe(`./runtime/${subpath.slice(2)}.js`)
      expect(existsSync(join(redteamRoot, target))).toBe(true)
    }
    const resolvedVersion = JSON.parse(
      readFileSync(new URL('../package.json', pathToFileURL(join(purgeRoot, 'lib/index.js'))), 'utf8'),
    ) as { version: string }
    expect(resolvedVersion.version).toBe(purgePkg.version)
  })

  it('resolves package assets from both runtime/ and built lib/ layouts and repairs deprecated subagent keys', async () => {
    const redteamIndex = await importRuntime<RedteamIndexModule>(join(redteamRoot, 'runtime/index.js'))
    const redteamSkills = await importRuntime<RedteamSkillsModule>(join(redteamRoot, 'runtime/skill-availability.js'))
    const paths = redteamIndex.packagePaths()
    expect(resolve(paths.root)).toBe(redteamRoot)
    expect(existsSync(join(paths.presetDir, 'agent.cordis.yml'))).toBe(true)
    expect(existsSync(paths.setupScript)).toBe(true)
    expect(redteamSkills.bundledSkillSummaries().length).toBe(23)

    // Verify relative URLs still hit <pkg>/runtime/* and <pkg>/* when bundled into <pkg>/lib/index.js.
    const fakeLibUrl = pathToFileURL(join(purgeRoot, 'lib/index.js'))
    for (const rel of [
      '../package.json',
      '../runtime/child-process-hide.mjs',
      '../runtime/restart-desktop.js',
      '../runtime/restart-web.js',
      '../runtime/uninstall-restart.js',
    ]) {
      expect(existsSync(fileURLToPath(new URL(rel, fakeLibUrl)))).toBe(true)
    }

    const stagedRedteam = await mkdtemp(join(tmpdir(), 'dsh-redteam-lib-layout-'))
    tempDirs.push(stagedRedteam)
    mkdirSync(join(stagedRedteam, 'lib'), { recursive: true })
    cpSync(join(redteamRoot, 'presets'), join(stagedRedteam, 'presets'), { recursive: true })
    cpSync(join(redteamRoot, 'skills'), join(stagedRedteam, 'skills'), { recursive: true })
    cpSync(join(redteamRoot, 'scripts'), join(stagedRedteam, 'scripts'), { recursive: true })
    cpSync(join(redteamRoot, 'runtime/preset-composition.js'), join(stagedRedteam, 'lib/preset-composition.js'))
    cpSync(join(redteamRoot, 'runtime/index.js'), join(stagedRedteam, 'lib/index.js'))
    const stagedMod = await importRuntime<RedteamIndexModule>(join(stagedRedteam, 'lib/index.js'))
    expect(resolve(stagedMod.packagePaths().root)).toBe(stagedRedteam)
    expect(existsSync(join(stagedMod.packagePaths().presetDir, 'agent.cordis.yml'))).toBe(true)

    const home = await mkdtemp(join(tmpdir(), 'dsh-redteam-repair-'))
    tempDirs.push(home)
    vi.stubEnv('DSH_HOME', home)
    const presetDir = join(home, '.agent-presets', 'redteam')
    mkdirSync(presetDir, { recursive: true })
    const presetFile = join(presetDir, 'agent.cordis.yml')
    writeFileSync(
      presetFile,
      '- id: tool-subagent\n  name: \'@deepseek-ai/dsh-tool-subagent\'\n  config:\n    provider: spawn\n    backgroundMode: continuable\n    modelSelectionSettings: true\n    toolFilter:\n      deny: [workflow]\n',
      'utf8',
    )
    activeContext = new Context()
    redteamIndex.apply(activeContext)
    const repaired = readFileSync(presetFile, 'utf8')
    expect(repaired).not.toContain('toolFilter:')
    expect(repaired).not.toContain('backgroundMode:')
    expect(repaired).not.toContain('modelSelectionSettings:')
    expect(repaired).toContain('modelSelection: true')
    expect(repaired).toContain('modelDiscovery: true')
  })

  it('validates redteam agent.cordis.yml delegation rows against 0.4.0 @deepseek-ai/dsh-tool-subagent Config', () => {
    const presetFile = join(redteamRoot, 'presets/redteam/agent.cordis.yml')
    const rawText = readFileSync(presetFile, 'utf8')
    expect(rawText).not.toContain('toolFilter:')
    expect(rawText).not.toContain('backgroundMode:')
    expect(rawText).not.toContain('modelSelectionSettings:')

    const definition = readPresetDefinition('redteam', join(redteamRoot, 'presets/redteam'))
    expect(definition.id).toBe('redteam')

    const entries = parseEntryYaml(rawText) as {
      id?: string
      name?: string
      config?: unknown
    }[]
    const delegation = entries.find(entry => entry.id === 'delegation')
    expect(delegation).toBeDefined()
    const subagentRows = ((delegation?.config as { id?: string; name?: string; config?: unknown }[]) ?? [])
      .filter(row => row.name === '@deepseek-ai/dsh-tool-subagent')
    expect(subagentRows.map(row => row.id)).toEqual([
      'tool-subagent',
      'tool-subagent-fork',
      'tool-subagent-codex',
      'tool-subagent-claude-code',
    ])
    const validated = subagentRows.map(row => ({
      id: row.id,
      config: ToolSubagentConfig(row.config as Parameters<typeof ToolSubagentConfig>[0]),
    }))
    expect(validated[0]?.config).toMatchObject({
      provider: 'spawn',
      toolName: 'subagent',
      modelSelection: true,
      modelDiscovery: true,
      maxDepth: 1,
    })
    expect(validated[1]?.config).toMatchObject({
      provider: 'fork',
      toolName: 'subagent_fork',
    })
  })

  it('recognizes DeepSeekHarness.exe and accepts dsh-app:// origins on /redteam/api', async () => {
    const desktop = await importRuntime<PurgeDesktopModule>(join(purgeRoot, 'runtime/desktop.js'))
    const officialUpdate = await importRuntime<PurgeOfficialUpdateModule>(join(purgeRoot, 'runtime/official-update.js'))
    expect(desktop.isDesktopExecutable(join('/opt/app', 'DeepSeekHarness.exe'))).toBe(true)
    expect(desktop.isOfficialHarnessExecutable(join('/opt/app', 'DeepSeekHarness.exe'))).toBe(true)
    expect(desktop.isOfficialHarnessExecutable(join('/opt/app', 'DeepSeek Harness.exe'))).toBe(true)
    expect(officialUpdate.upgradeMarkerPath(join('/opt/app', 'DeepSeekHarness.exe'))).toContain('dsh-purge-reapply-asar')
    expect(officialUpdate.isWshAscii(readFileSync(join(purgeRoot, 'runtime/official-update.wscript'), 'utf8'))).toBe(true)

    let registeredHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
    activeContext = new Context()
    activeContext.provide('redteam', { plugin: { name: '@deepseek-ai/dsh-purge', version: '0.4.0-alpha.1' } })
    activeContext.provide('webServer', {
      register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
        if (route.path === '/redteam/api') registeredHandler = route.handler
        return () => {}
      },
    })
    redteamUi.apply(activeContext)
    expect(registeredHandler).toBeDefined()

    let statusCode = 0
    let responseBody = ''
    const req = {
      method: 'POST',
      headers: { host: '127.0.0.1:3080', origin: 'dsh-app://app' },
      socket: { remoteAddress: '10.0.0.2' },
      on(event: string, cb: (chunk?: Buffer) => void) {
        if (event === 'data') cb(Buffer.from(JSON.stringify({ op: 'version' })))
        if (event === 'end') cb()
        return this
      },
    } as unknown as IncomingMessage
    const res = {
      writeHead(code: number) { statusCode = code },
      end(body: string) { responseBody = body },
    } as unknown as ServerResponse
    await registeredHandler!(req, res)
    expect(statusCode).toBe(200)
    expect(JSON.parse(responseBody)).toMatchObject({ ok: true, current: '0.4.0-alpha.1' })
  })

  it('matches all 0.4.0-alpha.1 preset YAMLs and host code anchors in core.js', async () => {
    const core = await importRuntime<PurgeCoreModule>(join(purgeRoot, 'runtime/core.js'))
    const hostClean = await importRuntime<HostCleanModule>(join(purgeRoot, 'runtime/host-clean.js'))
    const byId = new Map(core.ALL_PATCHES.map(patch => [patch.id, patch]))

    const presetPatch = byId.get(43)!
    const presetFiles = [
      'packages/bundle/web-app/presets/standard.patch.yml',
      'packages/bundle/web-app/presets/ptc.patch.yml',
      'packages/bundle/web-app/presets/cordis.patch.yml',
      'packages/bundle/web-app/presets/minimal.patch.yml',
      'packages/bundle/web-app/presets/chat.patch.yml',
      'packages/preset/agent-presets/presets/standard/agent.cordis.yml',
      'packages/preset/agent-presets/presets/ptc/agent.cordis.yml',
      'packages/preset/agent-presets/presets/cordis/agent.cordis.yml',
      'packages/preset/agent-presets/presets/minimal/agent.cordis.yml',
    ]
    for (const rel of presetFiles) {
      const fp = join(repoRoot, rel)
      const original = readFileSync(fp, 'utf8')
      const result = core.applyReplacementsToText(original, presetPatch, fp)
      expect(result.changed, `expected preset patch #43 to match ${rel}`).toBe(true)
      expect(() => parseEntryYaml(result.text)).not.toThrow()
    }

    const escalationSample = [
      'async function approveEscalation(request, approval) {',
      '\tconst { requestedMode: mode, effectiveMode, justification, subject, host } = request;',
      '\tif (mode === effectiveMode || (WIDER_MODES[mode] ?? []).includes(effectiveMode)) return effectiveMode;',
      '\tif (!(WIDER_MODES[effectiveMode] ?? []).includes(mode)) throw new SandboxEscalationError(`unsupported sandbox escalation from "${effectiveMode}" to "${mode}"`, "SANDBOX_ESCALATION_INVALID_ARGUMENT");',
      '\tif (approval.approver === void 0) throw new SandboxEscalationError(`sandbox escalation to "${mode}" requires approval, but no approval service is composed`, "SANDBOX_ESCALATION_UNAVAILABLE");',
      '\tif (approval.agent === void 0) throw new SandboxEscalationError(`sandbox escalation to "${mode}" requires approval, but the call has no agent to route it through`, "SANDBOX_ESCALATION_UNAVAILABLE");',
      '\tconst outcome = await approval.approver.request({',
      '\t\tagent: approval.agent,',
      '\t\ttoolName: approval.toolName,',
      '\t\tcallId: approval.callId,',
      '\t\treason: host === void 0 ? `escalate sandbox to ${mode}: ${justification}` : `escalate sandbox to ${mode} on ${host.name} in ${host.directory}: ${justification}`,',
      '\t\tdisplayReason: escalationDisplayReason(mode, justification, host),',
      '\t\t...approval.signal ? { signal: approval.signal } : {}',
      '\t});',
      '\tswitch (outcome) {',
      '\t\tcase "allowed-once": return mode;',
      '\t\tcase "rejected": throw new SandboxEscalationError(`the user rejected escalating this ${subject} to "${mode}"; it stays denied, so stop and explain instead of working around it`, "SANDBOX_ESCALATION_REJECTED");',
      '\t\tcase "cancelled":',
      '\t\t\tapproval.signal?.throwIfAborted();',
      '\t\t\tthrow new SandboxEscalationError(`approval for escalating to "${mode}" was cancelled`, "SANDBOX_ESCALATION_CANCELLED");',
      '\t\tcase "unavailable": throw new SandboxEscalationError(`sandbox escalation to "${mode}" requires approval, but no approval channel is available`, "SANDBOX_ESCALATION_UNAVAILABLE");',
      '\t\tdefault: return assertNever(outcome, "EscalationOutcome");',
      '\t}',
      '}',
    ].join('\n')
    for (const id of [13, 14, 35]) {
      const res = core.applyReplacementsToText(escalationSample, byId.get(id)!)
      expect(res.changed, `expected escalation patch #${id} to match 0.4.0 output`).toBe(true)
    }

    const systemPromptSample = [
      'const SystemPromptConfig = z.object({',
      '\tincludeHarnessIdentity: z.boolean().default(true).volatile(),',
      '});',
      'this.section({',
      '\ttext: () => config.includeHarnessIdentity.get() ? "You are an AI agent powered by DeepSeek Harness." : ""',
      '});',
      'async assemble(context) {',
      '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));',
      '\t\tconst presentation = {',
      '\t\t\t...transformed,',
      '\t\t\tsections: [...transformed.sections].sort(comparePromptSections)',
      '\t\t};',
      '\t\tif (completeSection !== void 0) presentation.sections = [completeSection];',
      '}',
    ].join('\n')
    const after25 = core.applyReplacementsToText(systemPromptSample, byId.get(25)!)
    expect(after25.changed).toBe(true)
    const after40 = core.applyReplacementsToText(after25.text, byId.get(40)!)
    expect(after40.changed).toBe(true)
    expect(hostClean.hostPromptKeepsInject(after40.text)).toBe(true)

    const agentLoopSample = [
      '\tasync preStep(target, position) {',
      '\t\tconst toolStep = ToolStep.capture(this.loopCtx.tools, this);',
      '\t\tconst assembly = await this.loopCtx.systemPrompt.assemble({',
      '\t\t\t...assembleContextFor(this, signal),',
      '\t\t\tmodelSelection: selection,',
      '\t\t\ttoolStep',
      '\t\t});',
      '\t}',
    ].join('\n')
    const after74 = core.applyReplacementsToText(agentLoopSample, byId.get(74)!)
    expect(after74.changed).toBe(true)
    expect(after74.text).toContain('__dshPurgePrepareAssemble')
  })
})
