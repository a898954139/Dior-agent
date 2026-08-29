import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const root = resolve(packageDir, '../../..')
const artifact = (path: string): string => join(root, path)
const artifactUrl = (path: string): string => pathToFileURL(artifact(path)).href
const requiredArtifacts = [
  'packages/experimental/dior-controller/lib/index.js',
  'packages/experimental/dior-controller/lib/typert.remote-client.js',
].every(path => existsSync(artifact(path)))

describe.skipIf(!requiredArtifacts)('Dior controller built LIB', () => {
  it('loads Host and generated Remote artifacts and exposes the controller codecs', async () => {
    const script = `
      const host = await import(${JSON.stringify(artifactUrl('packages/experimental/dior-controller/lib/index.js'))})
      const remote = await import(${JSON.stringify(artifactUrl('packages/experimental/dior-controller/lib/typert.remote-client.js'))})
      console.log(JSON.stringify({
        className: host.default.name,
        methods: remote.default.descriptors.map(descriptor => descriptor.id),
      }))
    `
    const result = await runPlainNode(script)
    expect(result.exitCode, `stderr:\n${result.stderr}`).toBe(0)
    const output = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as { className: string; methods: string[] }
    expect(output.className).toBe('DiorControllerService')
    expect(output.methods).toContain('@deepseek-ai/dsh-experimental-dior-controller#diorController/view')
    expect(output.methods).toContain('@deepseek-ai/dsh-experimental-dior-controller#diorController/startPhase')
  })
})

function runPlainNode(script: string): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: packageDir, encoding: 'utf8', timeout: 30_000 }, (error, stdout, stderr) => {
      resolveRun({ exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr })
    })
  })
}
