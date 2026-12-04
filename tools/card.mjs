#!/usr/bin/env node
// Draws the profile card from live GitHub and npm numbers: card/{dark,light}.svg for wide screens
// and card/{dark,light}-narrow.svg for phones.
// Text sits on a fixed character grid and every graph is a matrix of dots whose size carries the
// value, so the card reads the same in any monospace font the viewer happens to have.
// usage: GH_TOKEN=<token> node tools/card.mjs
// Any failed request aborts the run, which leaves the committed card as it was.
import { mkdir, writeFile } from "node:fs/promises";

const ME = "nick-delirium";
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!TOKEN) throw new Error("GH_TOKEN is not set");

// ---------------------------------------------------------------------------------- data

const headers = {
  accept: "application/vnd.github+json",
  authorization: `Bearer ${TOKEN}`,
  "user-agent": "profile-card",
};

async function get(url, withAuth = true, tries = 3) {
  const res = await fetch(url, { headers: withAuth ? headers : { "user-agent": "profile-card" } }).catch((e) => e);
  if (res instanceof Error) {
    // a dropped connection is worth one more go
    if (tries <= 1) throw res;
    await new Promise((done) => setTimeout(done, 3000));
    return get(url, withAuth, tries - 1);
  }
  if (res.ok) return [await res.json(), res];
  // a rate limit says when to come back, and when it does not, a minute covers the search window
  if (tries > 1 && (res.status === 403 || res.status === 429)) {
    const reset = +res.headers.get("x-ratelimit-reset") * 1000 - Date.now();
    const wait = +res.headers.get("retry-after") * 1000 || (res.headers.get("x-ratelimit-remaining") === "0" && reset) || 60_000;
    await new Promise((done) => setTimeout(done, Math.min(Math.max(wait, 1000), 120_000) + 1000));
    return get(url, withAuth, tries - 1);
  }
  throw new Error(`${res.status} ${url}`);
}

async function gql(query) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers,
    body: JSON.stringify({ query }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) throw new Error(`graphql: ${JSON.stringify(body.errors || res.status)}`);
  return body.data;
}

async function profile() {
  const { user } = await gql(`{ user(login: "${ME}") {
    createdAt
    followers { totalCount }
    repositories(ownerAffiliations: OWNER, isFork: false, first: 100) { nodes { stargazerCount } }
    contributionsCollection {
      totalCommitContributions restrictedContributionsCount totalPullRequestContributions
      totalPullRequestReviewContributions totalIssueContributions
      totalRepositoriesWithContributedCommits
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount weekday } } }
    }
  } }`);
  return user;
}

async function perYear(firstYear) {
  const thisYear = new Date().getUTCFullYear();
  const years = Array.from({ length: thisYear - firstYear + 1 }, (_, i) => firstYear + i);
  const { user } = await gql(`{ user(login: "${ME}") { ${years
    .map((y) => `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { contributionCalendar { totalContributions } }`)
    .join(" ")} } }`);
  return years.map((y) => ({ year: y, total: user[`y${y}`].contributionCalendar.totalContributions }));
}

/** weekday x hour counts of the latest commits, in the clock of wherever each was written */
async function commitHours() {
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  const seen = new Set();
  for (let page = 1; page <= 10; page++) {
    const [body] = await get(
      `https://api.github.com/search/commits?q=author:${ME}&sort=author-date&order=desc&per_page=100&page=${page}`
    );
    for (const item of body.items) {
      if (seen.has(item.sha)) continue;
      seen.add(item.sha);
      const m = /^(\d+)-(\d+)-(\d+)T(\d+)/.exec(item.commit.author.date);
      if (!m) continue;
      grid[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()][+m[4]]++;
    }
    if (body.items.length < 100) break;
  }
  return { grid, count: seen.size };
}

async function openreplay() {
  const users = [];
  let url = "https://api.github.com/repos/openreplay/openreplay/contributors?per_page=100";
  while (url) {
    const [page, res] = await get(url);
    users.push(...page.filter((u) => u.type === "User"));
    url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") || "")?.[1];
  }
  const i = users.findIndex((u) => u.login === ME);
  if (i < 0) throw new Error(`${ME} is not among the openreplay contributors`);
  return { rank: i + 1, total: users.length, commits: users[i].contributions };
}

async function trackerDownloads() {
  const [body] = await get("https://api.npmjs.org/downloads/point/last-month/@openreplay/tracker", false);
  return body.downloads;
}

// ------------------------------------------------------------------------------- drawing

const W = 840;
const CW = 8; // one character cell
const P = 15; // dot pitch, shared by every matrix
const R = 6.4; // the largest dot
const COL = 49; // characters in a column
const RIGHT = W - COL * CW;
const LH = 22;

const THEMES = {
  dark: { ink: "#e9e6df", mute: "#8d939c", faint: "#3a414b", dot: "#f2b441", label: "#5d646e" },
  light: { ink: "#1d2025", mute: "#666d76", faint: "#c9ced5", dot: "#c9860a", label: "#a0a7b0" },
};

const n = (v) => v.toLocaleString("en-US");
const f = (v) => +v.toFixed(1);
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** one run of text, stretched to exactly its share of the character grid */
const text = (x, y, s, cls = "", end = false) =>
  `<text x="${f(x)}" y="${y}"${cls ? ` class="${cls}"` : ""}${end ? ' text-anchor="end"' : ""} textLength="${s.length * CW}">${esc(s)}</text>`;

/** several runs on one line, from x rightwards, or ending at x when `end` is set */
function line(x, y, runs, end = false) {
  const length = runs.reduce((sum, [s]) => sum + s.length, 0);
  let at = end ? x - length * CW : x;
  return runs
    .map(([s, cls]) => {
      const out = s.trim() ? text(at + (s.length - s.trimStart().length) * CW, y, s.trim(), cls) : "";
      at += s.length * CW;
      return out;
    })
    .join("");
}

/** label ......... value, across one column */
function leader(x, y, label, value) {
  const dots = ".".repeat(Math.max(3, COL - label.length - value.length - 2));
  return text(x, y, label) + text(x + (label.length + 1) * CW, y, dots, "f") + text(x + COL * CW, y, value, "i", true);
}

/** a dot whose area follows `share` (0..1); an empty cell stays as a faint speck */
const dot = (cx, cy, share, cls = "d", max = R) =>
  share > 0
    ? `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(1.7 + (max - 1.7) * Math.sqrt(Math.min(1, share)))}" class="${cls}"/>`
    : `<circle cx="${f(cx)}" cy="${f(cy)}" r="1.1" class="e"/>`;

/** the value most cells sit under, so one wild day does not flatten the rest */
function ceiling(values, q = 0.97) {
  const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 1;
}

const weekdayLabels = (x, top, pitch = P) =>
  [["mon", 1], ["wed", 3], ["fri", 5]].map(([s, row]) => text(x, top + row * pitch + pitch / 2 + 4.5, s, "l")).join("");

/** a run of weeks, one dot a day, with the months named underneath; `from` keeps the sweep in order */
function calendar(weeks, left, top, pitch, peak, from = 0) {
  const out = [];
  weeks.forEach((week, i) => {
    out.push(
      `<g style="--i:${from + i}">${week.contributionDays
        .map((d) => dot(left + i * pitch + pitch / 2, top + d.weekday * pitch + pitch / 2, d.contributionCount / peak, "d", (R * pitch) / P))
        .join("")}</g>`
    );
  });
  let last = -9;
  weeks.forEach((week, i) => {
    const first = week.contributionDays.find((d) => d.date.endsWith("-01")) || (from + i === 0 && week.contributionDays[0]);
    if (!first || i - last < 3 || i > weeks.length - 2) return;
    out.push(text(left + i * pitch + 2, top + 7 * pitch + 18, MONTHS[+first.date.slice(5, 7) - 1], "l"));
    last = i;
  });
  return out.join("\n");
}

/** each section draws itself in one column at (x, y), y being the baseline of its title */
const SECTIONS = {
  months(data, x, y) {
    const cc = data.user.contributionsCollection;
    const rows = [
      ["commits", cc.totalCommitContributions],
      ["pull requests", cc.totalPullRequestContributions],
      ["reviews", cc.totalPullRequestReviewContributions],
      ["issues", cc.totalIssueContributions],
      ["in private repositories", cc.restrictedContributionsCount],
      ["repositories committed to", cc.totalRepositoriesWithContributedCommits],
    ];
    return {
      svg: [text(x, y, "last 12 months", "i"), ...rows.map(([label, value], i) => leader(x, y + 30 + i * LH, label, n(value)))],
      bottom: y + 30 + (rows.length - 1) * LH,
    };
  },

  // when the commits land
  hours(data, x, y) {
    const { grid, count } = data.hours;
    const byHour = Array.from({ length: 24 }, (_, h) => grid.reduce((sum, row) => sum + row[h], 0));
    const busiest = byHour.indexOf(Math.max(...byHour));
    const top = y + 16;
    const left = x + COL * CW - 24 * P;
    const peak = ceiling(grid.flat());
    const svg = [
      text(x, y, `commit hours, last ${n(count)} commits`, "i"),
      line(x + COL * CW, y, [["busiest at "], [`${String(busiest).padStart(2, "0")}:00`, "i"]], true),
      weekdayLabels(x, top),
    ];
    grid.forEach((row, day) =>
      row.forEach((v, hour) => svg.push(dot(left + hour * P + P / 2, top + day * P + P / 2, v / peak, "s")))
    );
    for (const hour of [0, 6, 12, 18]) svg.push(text(left + hour * P, top + 7 * P + 18, String(hour).padStart(2, "0"), "l"));
    return { svg, bottom: top + 7 * P + 18 };
  },

  // every year since the account was opened: a bar is a few columns of small dots,
  // and a column is one dashed line with round caps
  years(data, x, y) {
    const years = data.years;
    const S = P / 3;
    const across = 4;
    const rows = (7 * P) / S;
    const barW = across * S;
    const step = (COL * CW - barW) / Math.max(1, years.length - 1);
    const unit = Math.max(...years.map((year) => year.total)) / (rows * across);
    const top = y + 16;
    const bottom = top + rows * S - S / 2;
    const svg = [
      text(x, y, "contributions per year", "i"),
      line(x + COL * CW, y, [[n(years.reduce((sum, year) => sum + year.total, 0)), "i"], [` since ${years[0].year}`]], true),
    ];
    years.forEach((year, k) => {
      const dots = year.total ? Math.max(1, Math.round(year.total / unit)) : 0;
      for (let j = 0; j < across; j++) {
        const tall = Math.floor(dots / across) + (j < dots % across ? 1 : 0);
        if (!tall) continue;
        const cx = f(x + k * step + S / 2 + j * S);
        svg.push(`<line x1="${cx}" x2="${cx}" y1="${f(bottom)}" y2="${f(bottom - (tall - 1) * S - 0.01)}" class="c"/>`);
      }
      const now = k === years.length - 1;
      svg.push(text(x + k * step + (barW - 2 * CW) / 2, top + rows * S + 18, String(year.year).slice(2), now ? "" : "l"));
    });
    return { svg, bottom: top + rows * S + 18 };
  },

  open(data, x, y) {
    const rows = [
      ["rank among openreplay contributors", `#${data.openreplay.rank} of ${data.openreplay.total}`],
      ["commits to openreplay/openreplay", n(data.openreplay.commits)],
      ["tracker installs from npm, a month", `${(data.tracker / 1e6).toFixed(2)}M`],
      ["stars on my own repositories", n(data.user.repositories.nodes.reduce((sum, r) => sum + r.stargazerCount, 0))],
      ["followers", n(data.user.followers.totalCount)],
    ];
    return {
      svg: [text(x, y, "in the open", "i"), ...rows.map(([label, value], i) => leader(x, y + 30 + i * LH, label, value))],
      bottom: y + 30 + (rows.length - 1) * LH,
    };
  },
};

/** the wide card sets the sections in two columns; the narrow one, for phones, stacks them in one */
function draw(data, theme, narrow) {
  const c = THEMES[theme];
  const width = narrow ? COL * CW : W;
  const calendarData = data.user.contributionsCollection.contributionCalendar;
  const weeks = calendarData.weeks;
  const days = weeks.flatMap((w) => w.contributionDays);
  const peak = ceiling(days.map((d) => d.contributionCount));
  const out = [`<text x="0" y="27" class="n">${ME}</text>`];

  // the year, one dot a day; on a phone it wraps into two halves
  let y = 62;
  out.push('<g class="y">');
  if (narrow) {
    const half = Math.ceil(weeks.length / 2);
    const pitch = width / half;
    out.push(calendar(weeks.slice(0, half), 0, y, pitch, peak));
    y += 7 * pitch + 44;
    out.push(calendar(weeks.slice(half), 0, y, pitch, peak, half));
    y += 7 * pitch;
  } else {
    out.push(weekdayLabels(0, y));
    out.push(calendar(weeks, W - weeks.length * P, y, P, peak));
    y += 7 * P;
  }
  out.push("</g>");

  let longest = 0;
  let run = 0;
  for (const d of days) longest = Math.max(longest, (run = d.contributionCount ? run + 1 : 0));
  const busiest = Math.max(...days.map((d) => d.contributionCount));
  const total = [[n(calendarData.totalContributions), "b"], [" contributions in the last year"]];
  y += 52;
  out.push(line(0, y, total));
  if (narrow) {
    y += LH;
    out.push(line(0, y, [["longest streak "], [`${longest} days`, "i"]]));
    out.push(line(width, y, [["busiest day "], [n(busiest), "i"]], true));
  } else {
    out.push(line(W, y, [["longest streak "], [`${longest} days`, "i"], ["     busiest day "], [n(busiest), "i"]], true));
  }

  const rows = narrow ? [["months"], ["hours"], ["years"], ["open"]] : [["months", "hours"], ["years", "open"]];
  let gap = 58;
  for (const row of rows) {
    const drawn = row.map((name, i) => SECTIONS[name](data, i * RIGHT, y + gap));
    for (const section of drawn) out.push(...section.svg);
    y = Math.max(...drawn.map((section) => section.bottom));
    gap = narrow ? 56 : 46;
  }

  const height = Math.round(y + 12);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="t">
<title id="t">${ME} on GitHub: ${n(calendarData.totalContributions)} contributions in the last year</title>
<style>
text{font:13.3px ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;fill:${c.mute}}
.n{font-size:24px;font-weight:600;letter-spacing:-.02em;fill:${c.ink}}
.i{fill:${c.ink}}.b{fill:${c.ink};font-weight:600}.f{fill:${c.faint}}.l{fill:${c.label}}
.c{stroke:${c.ink};stroke-width:3.2;stroke-linecap:round;stroke-dasharray:0 ${P / 3}}
.d{fill:${c.dot}}.s{fill:${c.ink}}.e{fill:${c.faint}}
.y circle{transform-box:fill-box;transform-origin:center;animation:in .7s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--i)*14ms)}
@keyframes in{from{transform:scale(0);opacity:0}}
@media (prefers-reduced-motion:reduce){.y circle{animation:none}}
</style>
${out.join("\n")}
</svg>
`;
}

// ----------------------------------------------------------------------------------- run

const user = await profile();
const [years, hours, or, tracker] = await Promise.all([
  perYear(new Date(user.createdAt).getUTCFullYear()),
  commitHours(),
  openreplay(),
  trackerDownloads(),
]);
const data = { user, years, hours, openreplay: or, tracker };

await mkdir("card", { recursive: true });
for (const theme of Object.keys(THEMES)) {
  await writeFile(`card/${theme}.svg`, draw(data, theme, false));
  await writeFile(`card/${theme}-narrow.svg`, draw(data, theme, true));
}
console.log(
  `card: ${user.contributionsCollection.contributionCalendar.totalContributions} contributions, ${hours.count} commits timed, openreplay #${or.rank}`
);
