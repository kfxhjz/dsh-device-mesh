#!/usr/bin/env node
/**
 * Build `release-body.md` for a tagged GitHub release.
 *
 * The body is generated from the version's English and Chinese `CHANGELOG.md`
 * sections, and embeds the matching `RELEASE.md` / `RELEASE.zh.md` known
 * limitations plus the tarball SHA-256 and install command. It mirrors the
 * bilingual DeepSeek Harness release-note layout with `#cn-v...` / `#en-v...`
 * jump links and matching heading anchors.
 *
 * Usage: node scripts/release-notes.mjs [--tarball <path> | --sha256 <hex>]
 * Reads:  package.json, CHANGELOG.md, CHANGELOG.zh.md, RELEASE.md, RELEASE.zh.md
 * Writes: release-body.md
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'

const pkg = JSON.parse(await readFile('package.json', 'utf8'))
const version = pkg.version
const tag = process.env.GITHUB_REF_NAME
const checkTagOnly = process.argv.includes('--check-tag')
if (checkTagOnly && (typeof tag !== 'string' || tag.length === 0)) {
  console.error('GITHUB_REF_NAME is not set; cannot verify the release tag')
  process.exit(1)
}
if (typeof tag === 'string' && tag.length > 0 && tag !== `v${version}`) {
  console.error(`release tag ${tag} does not match package.json version v${version}`)
  process.exit(1)
}
const args = process.argv.slice(2)
for (let index = 0; index < args.length; index += 1) {
  const argument = args[index]
  if (argument === '--check-tag') continue
  if (argument === '--tarball' || argument === '--sha256') {
    index += 1
    if (args[index] === undefined) {
      console.error(`${argument} needs a value`)
      process.exit(1)
    }
    continue
  }
  console.error(`unknown argument: ${argument}`)
  process.exit(1)
}

/** Slice a `## <heading>` section up to the next level-two heading. */
function levelTwoSection(lines, start) {
  if (start === -1) return ''
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index]?.startsWith('## ')) {
      end = index
      break
    }
  }
  return lines.slice(start + 1, end).join('\n').trim()
}

/** Find `## <version> - <date>` or `## <version>` in a changelog. */
function versionSection(text) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.startsWith(`## ${version} `) || line === `## ${version}`)
  return levelTwoSection(lines, start)
}

/** Find the known-limitations section in the matching release checklist. */
function knownLimitations(text, heading) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line === heading)
  return levelTwoSection(lines, start)
}

const [changelogEn, changelogZh, releaseEn, releaseZh] = await Promise.all([
  readFile('CHANGELOG.md', 'utf8'),
  readFile('CHANGELOG.zh.md', 'utf8'),
  readFile('RELEASE.md', 'utf8'),
  readFile('RELEASE.zh.md', 'utf8'),
])
const section = versionSection(changelogEn)
const sectionZh = versionSection(changelogZh)
const knownLimitationsEn = knownLimitations(releaseEn, '## 5. Known limitations to repeat in every release note')
const knownLimitationsZh = knownLimitations(releaseZh, '## 5. 每次 release notes 都要重复的已知限制')

if (checkTagOnly) {
  if (section === '') {
    console.error(`CHANGELOG.md has no "## ${version} - <date>" section`)
    process.exit(1)
  }
  if (sectionZh === '') {
    console.error(`CHANGELOG.zh.md has no "## ${version} - <date>" section`)
    process.exit(1)
  }
  if (knownLimitationsEn === '' || knownLimitationsZh === '') {
    console.error('RELEASE.md and RELEASE.zh.md must both have their §5 known-limitations section')
    process.exit(1)
  }
  process.stdout.write(`release tag v${version} matches package.json; English and Chinese changelog and RELEASE known-limitations sections are present\n`)
  process.exit(0)
}
if (section === '' || sectionZh === '') {
  console.error(`CHANGELOG.md and CHANGELOG.zh.md must both have a "## ${version} - <date>" section`)
  process.exit(1)
}
if (knownLimitationsEn === '' || knownLimitationsZh === '') {
  console.error('RELEASE.md and RELEASE.zh.md must both have their §5 known-limitations section')
  process.exit(1)
}

let tarball = `dsh-device-mesh-${version}.tgz`
let checksum = ''
const tarballFlag = process.argv.indexOf('--tarball')
const shaFlag = process.argv.indexOf('--sha256')
if (tarballFlag !== -1 && shaFlag !== -1) {
  console.error('use either --tarball or --sha256, not both')
  process.exit(1)
}
if (tarballFlag !== -1) {
  const value = process.argv[tarballFlag + 1]
  if (value === undefined) {
    console.error('--tarball needs a path')
    process.exit(1)
  }
  tarball = basename(value)
  const bytes = await readFile(value)
  checksum = createHash('sha256').update(bytes).digest('hex')
} else if (shaFlag !== -1) {
  const value = process.argv[shaFlag + 1]
  if (value === undefined || !/^[0-9a-f]{64}$/iu.test(value)) {
    console.error('--sha256 needs a 64-character hex digest')
    process.exit(1)
  }
  checksum = value.toLowerCase()
}
if (checksum === '') {
  console.error('provide --tarball <path> or --sha256 <hex> when generating release notes')
  process.exit(1)
}

const checksumLine = checksum === '' ? '' : `**SHA-256:** \`${checksum}\`\n\n`
const anchor = `v${version}`
// Keep historical release notes faithful when backfilling from older tags:
// only newer release checklists mention the Windows CI smoke-test job.
const windowsLineEn = releaseEn.includes('check-windows')
  ? '- Windows: CI covers build, typecheck, lint, script checks, unit tests and packing; browser E2E and the manual runtime matrix are not yet tested'
  : '- Windows: not in the tested matrix'
const windowsLineZh = releaseZh.includes('check-windows')
  ? '- Windows：CI 覆盖 build、typecheck、lint、脚本检查、单元测试与打包；浏览器 E2E 与人工运行时矩阵尚未测试'
  : '- Windows：不在测试矩阵内'
const body = `[中文](#user-content-cn-${anchor}) | [English](#user-content-en-${anchor})

<h3 id="cn-${anchor}">dsh-device-mesh ${version}</h3>

将附件 tarball 安装到 DSH profile，无需构建：

\`\`\`sh
dsh plugin --profile <profile> add ./${tarball}
\`\`\`

安装后重新构建并重启 DSH。\`$DSH_HOME/device-mesh/\` 下的设备身份与配对在升级后保留。
环境要求、配对与 relay 配置：https://github.com/kfxhjz/dsh-device-mesh/blob/main/README.zh.md

${checksumLine}### 已测试平台矩阵

- Linux 桌面与 Linux 服务端：直连（LAN/Tailscale）与 paseo-relay
- macOS 桌面：直连与 paseo-relay
${windowsLineZh}
- Android / iOS / 鸿蒙：尚无构建；主控端是 Web client

### 变更

${sectionZh}

### 已知限制

${knownLimitationsZh}

完整清单见 [v${version} 的 RELEASE.zh.md](https://github.com/kfxhjz/dsh-device-mesh/blob/v${version}/RELEASE.zh.md#5-每次-release-notes-都要重复的已知限制)。
本项目尚未经过独立第三方安全审计；在将设备暴露到不受信任网络之前，请阅读
[SECURITY.zh.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/SECURITY.zh.md)
的威胁模型与加固清单。

---

<h3 id="en-${anchor}">dsh-device-mesh ${version}</h3>

Install the attached tarball into a DSH profile; no build step is needed:

\`\`\`sh
dsh plugin --profile <profile> add ./${tarball}
\`\`\`

Rebuild and restart DSH after installing. Device identity and pairings under
\`$DSH_HOME/device-mesh/\` are preserved across upgrades. Requirements, pairing
and relay setup: https://github.com/kfxhjz/dsh-device-mesh/blob/main/README.md

${checksumLine}### Tested platform matrix

- Linux desktop and Linux server: direct (LAN/Tailscale) and paseo-relay
- macOS desktop: direct and paseo-relay
${windowsLineEn}
- Android / iOS / HarmonyOS: no build yet; the controller half is a Web client

### Changes

${section}

### Known limitations

${knownLimitationsEn}

The canonical list lives in [RELEASE.md at v${version}](https://github.com/kfxhjz/dsh-device-mesh/blob/v${version}/RELEASE.md#5-known-limitations-to-repeat-in-every-release-note).
This project has not undergone an independent third-party security audit; review
the threat model and hardening checklist in
[SECURITY.md](https://github.com/kfxhjz/dsh-device-mesh/blob/main/SECURITY.md)
before exposing a device to an untrusted network.
`

await writeFile('release-body.md', body)
process.stdout.write(`wrote bilingual release-body.md for v${version}${checksum === '' ? '' : ` (sha256 ${checksum})`}\n`)
