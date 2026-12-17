/**
 * Data collection for the profile card.
 *
 * Everything here is public data. The contribution calendar comes from the
 * HTML endpoint GitHub serves for the profile graph, which needs no auth and
 * carries exact per-day counts in its tooltips. A token is optional and only
 * raises the REST rate limit.
 */

const API = 'https://api.github.com'
const UA = 'newdee-profile-card'

function headers(token) {
  const h = {
    accept: 'application/vnd.github+json',
    'user-agent': UA,
    'x-github-api-version': '2022-11-28',
  }
  if (token) h.authorization = `Bearer ${token}`
  return h
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Retries transient failures rather than swallowing them.
 *
 * A dropped request used to be skipped silently, which quietly changed the
 * language sample size between runs and made the rendered card — and therefore
 * the committed diff — unstable. Rate limits and 5xx are retried; anything
 * still failing after the last attempt is raised so the build fails loudly
 * instead of publishing shifting numbers.
 */
async function getJson(url, token, attempts = 4) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { headers: headers(token) })
      if (res.ok) return res.json()

      const retryable = res.status === 403 || res.status === 429 || res.status >= 500
      lastError = new Error(`GET ${url} -> HTTP ${res.status} ${res.statusText}`)
      lastError.status = res.status
      if (!retryable || attempt === attempts) throw lastError

      const reset = Number(res.headers.get('x-ratelimit-reset'))
      const remaining = Number(res.headers.get('x-ratelimit-remaining'))
      let waitMs = 500 * 2 ** (attempt - 1)
      if (remaining === 0 && Number.isFinite(reset)) {
        waitMs = Math.max(waitMs, Math.min(60_000, reset * 1000 - Date.now() + 1000))
      }
      await sleep(waitMs)
    } catch (error) {
      lastError = error
      if (attempt === attempts) throw lastError
      await sleep(500 * 2 ** (attempt - 1))
    }
  }
  throw lastError
}

export async function fetchUser(login, token) {
  const u = await getJson(`${API}/users/${encodeURIComponent(login)}`, token)
  return {
    login: u.login,
    name: u.name || u.login,
    bio: u.bio || '',
    company: (u.company || '').replace(/^@/, ''),
    location: u.location || '',
    blog: u.blog || '',
    followers: u.followers || 0,
    following: u.following || 0,
    publicRepos: u.public_repos || 0,
    publicGists: u.public_gists || 0,
    createdAt: u.created_at,
  }
}

/** Walks every page so repo 101+ is not silently dropped. */
export async function fetchRepos(login, token) {
  const all = []
  for (let page = 1; page <= 10; page++) {
    const batch = await getJson(
      `${API}/users/${encodeURIComponent(login)}/repos?per_page=100&page=${page}&sort=pushed`,
      token
    )
    if (!Array.isArray(batch) || batch.length === 0) break
    all.push(...batch)
    if (batch.length < 100) break
  }

  return all
    // 排除名字与登录名相同的 profile 仓库：它每天被 CI 重写，pushed 永远是"刚刚"，
    // 留在列表里会固定占掉一个展示名额。
    .filter(
      (r) =>
        !r.fork &&
        !r.archived &&
        !r.private &&
        // GitHub 仓库名不区分大小写，统一转小写再比较
        r.name.toLowerCase() !== login.toLowerCase()
    )
    .map((r) => ({
      name: r.name,
      description: r.description || '',
      language: r.language || null,
      stars: r.stargazers_count || 0,
      forks: r.forks_count || 0,
      pushedAt: r.pushed_at || r.updated_at || null,
      url: r.html_url,
    }))
}

/** Languages below this share of a repo are treated as incidental. */
const LANG_NOISE_FLOOR = 0.02

/**
 * Language mix across the profile, normalised per repository.
 *
 * Raw byte totals are not usable here: a single static-site repo carries tens
 * of megabytes of generated HTML and drowns out everything else. Each repo
 * instead contributes a weight of exactly 1, split across its languages by
 * their share of that repo, so the result describes what the author works in
 * rather than which repo happens to be largest.
 */
export async function fetchLanguageMix(login, repos, token, sampleSize = 60) {
  // Deterministic ordering: the same repo set must always sample the same way.
  const ranked = [...repos]
    .sort(
      (a, b) =>
        b.stars - a.stars ||
        String(b.pushedAt).localeCompare(String(a.pushedAt)) ||
        a.name.localeCompare(b.name)
    )
    .slice(0, sampleSize)

  const weights = new Map()
  const repoCounts = new Map()
  const rawBytes = new Map()
  let sampled = 0

  for (const repo of ranked) {
    // No catch here on purpose: a partial sample silently changes every
    // percentage on the card, so a failure must stop the build.
    const bytes = await getJson(
      `${API}/repos/${encodeURIComponent(login)}/${encodeURIComponent(repo.name)}/languages`,
      token
    )

    const entries = Object.entries(bytes).map(([name, size]) => [name, Number(size) || 0])
    const repoTotal = entries.reduce((sum, [, size]) => sum + size, 0)
    // Repos GitHub reports no bytes for — empty, or nothing but assets — carry
    // no signal and are left out of the sample count shown on the card. This is
    // a property of the repo, not a transient failure, so it stays stable
    // across runs.
    if (repoTotal <= 0) continue
    sampled++

    const significant = entries.filter(([, size]) => size / repoTotal >= LANG_NOISE_FLOOR)
    const kept = significant.length > 0 ? significant : entries
    const keptTotal = kept.reduce((sum, [, size]) => sum + size, 0)

    for (const [name, size] of kept) {
      weights.set(name, (weights.get(name) || 0) + size / keptTotal)
      repoCounts.set(name, (repoCounts.get(name) || 0) + 1)
      rawBytes.set(name, (rawBytes.get(name) || 0) + size)
    }
  }

  const grandWeight = [...weights.values()].reduce((a, b) => a + b, 0)
  const languages = [...weights.entries()]
    .map(([name, weight]) => ({
      name,
      pct: grandWeight > 0 ? (weight / grandWeight) * 100 : 0,
      repos: repoCounts.get(name) || 0,
      bytes: rawBytes.get(name) || 0,
    }))
    .sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name))

  return { languages, sampled }
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
  return m ? m[1] : null
}

function decodeEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/**
 * Exact daily contribution counts for the trailing year.
 *
 * Each calendar cell carries the date; the count lives in a separate tooltip
 * element that points back at the cell by id. Reading levels alone would lose
 * the real numbers, so the two are joined here.
 */
export async function fetchContributions(login) {
  const res = await fetch(`https://github.com/users/${encodeURIComponent(login)}/contributions`, {
    headers: { 'user-agent': UA, 'x-requested-with': 'XMLHttpRequest' },
  })
  if (!res.ok) throw new Error(`contributions -> HTTP ${res.status}`)
  const html = await res.text()

  const countById = new Map()
  for (const m of html.matchAll(/<tool-tip\b([^>]*)>([\s\S]*?)<\/tool-tip>/g)) {
    const target = attr(m[1], 'for')
    if (!target) continue
    const text = decodeEntities(m[2]).trim()
    const num = text.match(/^([\d,]+)\s+contributions?\b/)
    countById.set(target, num ? Number(num[1].replace(/,/g, '')) : 0)
  }

  const days = []
  for (const m of html.matchAll(/<td\b([^>]*\bclass="[^"]*ContributionCalendar-day[^"]*"[^>]*)>/g)) {
    const tag = m[1]
    const date = attr(tag, 'data-date')
    if (!date) continue
    const id = attr(tag, 'id')
    const level = Number(attr(tag, 'data-level') || 0)
    const count = id && countById.has(id) ? countById.get(id) : 0
    days.push({ date, count, level })
  }

  days.sort((a, b) => a.date.localeCompare(b.date))

  // 正常年份的日历是 365/366 天。解析出太少的天数说明 GitHub 改了页面结构，
  // 与其渲染一张空日历并成功提交，不如让构建明确失败。
  if (days.length < 300) {
    throw new Error(`contributions: parsed only ${days.length} days, page layout may have changed`)
  }

  const total = days.reduce((sum, d) => sum + d.count, 0)
  const activeDays = days.filter((d) => d.count > 0).length

  let longestStreak = 0
  let run = 0
  let best = { date: null, count: 0 }
  for (const d of days) {
    if (d.count > 0) {
      run++
      if (run > longestStreak) longestStreak = run
    } else {
      run = 0
    }
    if (d.count > best.count) best = { date: d.date, count: d.count }
  }

  // The trailing day can still be in progress, so a zero there does not break
  // an otherwise live streak.
  let currentStreak = 0
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].count > 0) currentStreak++
    else if (i === days.length - 1) continue
    else break
  }

  const weeks = []
  for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7))

  return { total, days, weeks, activeDays, currentStreak, longestStreak, best }
}

/**
 * 最近几次提交，按时间倒序合并各仓库的最新提交。
 *
 * 公共事件流（/events/public）的 PushEvent 对机器人推送不回传 commits 明细，
 * 这里改用仓库的 commits API，数据完整且不依赖 90 天窗口。
 */
export async function fetchRecentCommits(login, repos, token, limit = 5, sampleSize = 5) {
  const ranked = [...repos]
    .sort(
      (a, b) =>
        String(b.pushedAt || '').localeCompare(String(a.pushedAt || '')) ||
        a.name.localeCompare(b.name)
    )
    .slice(0, sampleSize)

  const batches = await Promise.all(
    ranked.map(async (repo) => {
      try {
        const list = await getJson(
          `${API}/repos/${encodeURIComponent(login)}/${encodeURIComponent(repo.name)}` +
            '/commits?per_page=3',
          token
        )
        return (Array.isArray(list) ? list : []).map((c) => ({
          sha: c.sha || '',
          message: (c.commit?.message || '').split('\n')[0].trim(),
          repo: repo.name,
          at: c.commit?.author?.date || c.commit?.committer?.date || null,
        }))
      } catch (error) {
        // 空仓库没有提交可展示（GitHub 返回 409），跳过它不影响其余仓库。
        // 其余错误（限流、网络抖动）必须抛出：静默吞掉会让卡片偶发渲染成空提交列表。
        if (error.status === 409) return []
        throw error
      }
    })
  )
  const commits = batches.flat()

  return commits
    .filter((c) => c.message)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.sha.localeCompare(b.sha))
    .slice(0, limit)
}

export async function collect(login, token) {
  const [user, contributions] = await Promise.all([
    fetchUser(login, token),
    fetchContributions(login),
  ])
  const repos = await fetchRepos(login, token)
  const [commits, { languages, sampled }] = await Promise.all([
    fetchRecentCommits(login, repos, token),
    fetchLanguageMix(login, repos, token),
  ])

  return {
    user,
    repos,
    languages,
    commits,
    languageSample: { repos: sampled },
    contributions,
    totals: {
      stars: repos.reduce((s, r) => s + r.stars, 0),
      forks: repos.reduce((s, r) => s + r.forks, 0),
      sourceRepos: repos.length,
    },
  }
}

