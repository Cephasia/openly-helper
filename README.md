# Openly browser helper

This is OPTIONAL. It is the hidden browser behind the Openly Worker (the `openly-fetcher` folder). When a visitor pastes a website address in the site editor, the Worker passes it here. Without it, pasted addresses still work through the Worker's plain downloader, but websites that build themselves with JavaScript may open incomplete. This helper opens the site in a real browser, scrolls all of it, and keeps every file the browser really loads: pictures (including ones that only load as you scroll), styles, fonts, scripts and videos. It sends them back so the editor can open the site exactly as it looks online.

Visitors never see or use this helper. Only your Worker talks to it.

## Put it online on Render (free, no card needed as far as Render's pages say) — about 10 minutes
Render runs it from a GitHub repository, so first:
1. Go to https://github.com/new, name it `openly-helper`, make it **Public**, create it.
2. Click **uploading an existing file**, drag in everything from this folder (`server.js`, `package.json`, `Dockerfile`, `render.yaml`, `README.md`), then **Commit changes**.

Then on Render:
3. Make a free account at https://render.com (sign in with GitHub).
4. Click **New → Web Service**, choose your `openly-helper` repository.
5. Set: **Language/Runtime: Docker**, **Instance type: Free**. Leave the build and start commands empty (the Dockerfile does it).
6. Open **Environment** and add these three:
   - `CAPTURE_KEY` = a long made-up password (20+ letters and numbers). Keep it: the Worker needs the same text.
   - `LOW_MEMORY` = `1`   (this is what lets it fit the free 512 MB)
   - `NODE_OPTIONS` = `--max-old-space-size=160`
7. Press **Create Web Service**. The first build takes several minutes. When it says **Live**, open its address (like `https://renderer-abcd.onrender.com`). You should see "It's running."
8. In **Cloudflare → Workers & Pages → your `openly-fetcher` Worker → Settings → Variables and Secrets** add:
   - `RENDERER_URL` = the Render address, with no slash at the end
   - `CAPTURE_KEY` = the same password from step 6 (add it as a Secret)
   Then deploy again.

(If you use Render's "Blueprint" option instead, `render.yaml` already holds the settings above; you then only add the `CAPTURE_KEY` value.)

## Keep it awake (optional, free)
A free Render service sleeps after 15 minutes without visitors and takes about a minute to wake. The editor already starts waking it as soon as a visitor clicks the address box, and shows "Waking the browser helper…" if it is slow. To make it rarely sleep, make a free account at https://uptimerobot.com and add an HTTP monitor for `https://YOUR-ADDRESS.onrender.com/health` that checks every 5 minutes.

## Settings (all optional)
| Name | What it does | Default |
|---|---|---|
| `LOW_MEMORY` | `1` = one thing at a time and smaller limits, for 512 MB hosts | off |
| `BIG_TOTAL_MB` / `BIG_FILE_MB` / `BIG_MEDIA_MB` | limits used for desktop visitors | 220 / 90 / 90 (light mode: 150 / 24 / 60) |
| `CAPTURE_BUDGET_MS` | time allowed per site | 40000 |
| `MAX_PARALLEL` | sites copied at the same moment | 2 (light mode: 1) |
| `QUEUE_MAX` | visitors allowed to wait in line | 60 |
| `QUEUE_WAIT_MS` | longest a visitor waits before the editor uses the plain downloader | 70000 |
| `PER_IP` | copies one visitor may have going at once | 2 |
| `CACHE_MB` / `CACHE_TTL_MIN` | saved copies kept so the same website is not copied twice | 150 (light) or 600 / 120 |

**Many visitors at once.** Extra visitors wait in a line and are told their place ("number 3 in line, about 40 seconds"). If several people paste the same website, it is copied once and shared. Recently copied websites open instantly from a saved copy. To serve more people at the same moment, use a bigger Render plan with a higher `MAX_PARALLEL`, or add more helpers: put several addresses in the Worker's `RENDERER_URL`, separated by commas.

Phones and tablets always use the safe limits (about 70 MB per site). Desktop computers get the higher ones. A bigger host can simply leave `LOW_MEMORY` off.

## Safety built in
- Only answers requests that carry the secret `CAPTURE_KEY`, so nobody else can use it.
- Refuses private and internal addresses for every request the page makes and for every redirect.
- Keeps no data. Skips tracking and advertising scripts.
- Hard ceilings: no more than 400 MB per site and 150 MB per file, whatever is requested.

## Honest limits
- The free plan has 512 MB of memory, so very heavy pages can fail; the editor then falls back to the plain downloader and tells the visitor.
- Free hosts sleep when unused (first request after a quiet time: about a minute).
- Sites behind a login, a paywall or a strong "are you a robot?" check cannot be opened. The editor tells the visitor plainly.
- Stops after about 40 seconds and at most 14 pages per site, so huge sites are saved in part (the report says what was left out).
- Other free hosts that run Docker work too (for example Hugging Face Spaces: add the front-matter block and use port 7860); Render is the one I recommend because it does not ask for a card.
