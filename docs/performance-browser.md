# Local browser performance

The [paired performance command](performance.md) attempts a headless Firefox
sample when Playwright and its matching Firefox executable are already
installed. It finds `playwright-core` through normal Node resolution or uses
the existing package directory named by `FOLIO_PLAYWRIGHT_PATH`. The comparison
requires no new repository dependency or browser download. Missing Playwright
or Firefox leaves the browser sample unavailable and the Node samples usable.
Browser sampling runs locally.

The command builds both source variants in scratch directories using the same
production Vite configuration and installed dependencies. It serves each build
on its own loopback port and opens the same generated FB2 file with short and
long chapters and mixed markup. Every sample starts a new context at
390 × 844 with the English locale, paginated layout and page-turn animations
disabled. The contexts block service workers and requests to other origins.

`turnWallMs` is the median of 30 successive forward keyboard turns. Each
page first turns forward and back without measuring, then checks that the
reader returned to its initial page offset and chapter heading. The page
measures from keydown to the frame after it observes a changed page offset
or chapter heading. This gives the browser a paint opportunity and includes frame
scheduling. It excludes browser startup, book import and driver time between
turns. Firefox browser CPU is unavailable through Playwright. Node CPU in the
paired report covers the Node workloads.

For example, point the comparison at a Playwright package you already have.

```powershell
$env:FOLIO_PLAYWRIGHT_PATH = 'C:\path\to\node_modules\playwright-core'
npm run perf:compare
```
