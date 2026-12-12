# Indigo HTML dashboard

When the user requests HTML, render the self-contained Indigo Workspace from assets/fanpage-dashboard-template.html. scripts/render-dashboard.js embeds the approved runtime and exactly one data object; use the timestamped output names defined in state-and-output.md.

## Rendering contract

- Pass the HTML base path to the finalizer. It renders the dashboard from the validated JSON and uses `verifyHtmlState` to compare the complete embedded projection, including runId, payloadHash, and Linked classification. Default badges/counts use the same data as JSON and chat. Custom thresholds are temporary filtered views and Reset restores saved classification.
- Apply the fresh attachment rule in `state-and-output.md` and use the finalizer's fresh per-run delivery paths; their basenames must be `fb_stats_data_<unixTimestamp>.json` and `fb_stats_html_<unixTimestamp>.html` with one shared Unix-millisecond timestamp. Never attach a base path, cached path, or prior timestamped file.
- Keep the HTML under config/rules.json htmlMaxBytes. Do not load remote fonts, scripts, images, or analytics.
- Preserve full IDs and canonical URLs in JSON; show only verified Page-name links and clickable Reel N labels in HTML.
- Never copy demo numbers into a generated report.

Render optional `report.runErrors` in a visible “Page bỏ qua / Lỗi truy cập” panel above the Page board, including Page identity/URL, triggering Reel identity/URL, detection time, and Facebook message using text nodes and safe links. Keep errors visible regardless of filters and when there are no measured Pages.

## Data-driven regions

1. Header: Facebook mark, Thống Kê Fanpage, current time as HH:mm DD-MM-YYYY, derived comparison duration, completion badge, a layout toggle, and manual light/dark toggle. Keep the layout toggle in the header control group, immediately left of the theme toggle on desktop and mobile.
2. Four KPI cards: Fanpage, Reel hiển thị, Followers, Tổng lượt xem. Show only nonzero deltas. Animate numeric values from zero on first load with slower easing.
3. Views chart: current value plus up to seven compatible history points. When access errors reduce coverage, sum the same measured Pages at every point and show the shared Page count. Keep the current point at the right, visible values above points, compact time labels, real hover/focus values, and left-to-right animation only when history exists. Keep the chart card compact and color a negative delta red in both themes. Add a top-right button to hide or show the plot while keeping the current value and delta visible.
4. Filter rail: centered Search anything, Linked filter, Status filter, a Custom filter menu with Tăng/Giảm, Dưới 100 Views and Dưới 10 Views, a Reset icon beside Bộ lọc, expand-all, collapse-all, filtered-result count, and a separate warning frame shown only when visible ☣️ rows exist. Reset restores every filter control and the Reel visibility to its initial state. At the 980px stacked breakpoint, lay out Search and Linked, Status and Custom, and Expand and Collapse in three pairs. The link threshold spans both columns.
5. Page board defaults to one full-width `.indigo-page` per row at every viewport. The square layout button shows the list icon for one-column mode and the grid icon for two-column mode, changing its icon/label on each click; the same switch remains available on compact screens with tighter gaps. Switching modes uses a 720ms FLIP-style transform that interpolates each card's translate and scale, so blocks glide while their width and height contract or expand instead of snapping. In one-column mode, the Reel columns use the slightly larger list typography. Each card contains a verified Page-name link, Page ID, bright Followers icon/value, compact delta, Reel count, filtered Linked badges, and a smooth expand/collapse control.
6. Each open Page card keeps five separate columns: one-column mode uses 15% / 14% / 30% / 14% / 27%, while two-column mode uses 15% / 14% / 27% / 14% / 30% so Status has more room. The order is Reel, Linked, Views, K/H, Status. Headings are icon-only: 🎬, 🔗, 👁️, ⏱️, 📊. Reel and K/H stay compact while Status gets the widest column; the last three columns are separate and Status text can wrap. When a card is narrower than 560px, render each Reel with Reel and Linked on the first line, labeled Views and K/H below, and Status across the final line. Keep every field readable without horizontal scrolling.

Desktop body layout places the slightly narrower `.indigo-side` (220px) on the left and `.indigo-content` on the right; the header remains above both. At the 980px stack breakpoint, both grid placements reset so the side remains above the content with its bottom divider.

## Dynamic field rules

- Use report.meta for header time, page/reel totals, total Views, the shared milestone icon (👁️/🥉/🥈/🥇/🏆), aggregate deltas, and highlight text.
- Use report.summary for the Followers KPI; show No data only when the source is genuinely unavailable.
- Use report.pages in stored pageOrder and page.reels in stored reelOrder. Never recalculate or copy values between Reels.
- Place a `Ngưỡng☣️` range control below `Thu gọn tất cả` in the filter rail. Default it to 5K Views, keep its selectable range from 1K through 10K in 1K increments, initialize it from `report.warningThresholdViews` (the shared configured default), show the compact `K/M Views` value, and recalculate unlinked Reel badges, Linked filtering, per-Page counts, and the warning summary immediately while dragging.
- Render Views value/delta, velocityText, linkedKind, and statusText from the current report. Leave the Reel Views delta slot blank for zero change. Preserve the Views count and render K/H independently. Status colors come from statusKind; a trend also highlights Views and K/H. An unchanged K/H is rendered as `0` with the neutral unchanged color so it is distinct from an active rate; never render `0` merely because an incoming velocity is stale when Views increased.
- Use the canonical compact formatter for every displayed count: never leave a rounded `1000K`/`1000M` label; promote it to `1M`/`1B` (and apply the same rule to deltas, chart points, Followers, and K/H).
- Followers deltas use green for positive and red for negative, with a bordered compact pill close to the count.
- Linked badges derive only from linkedKind: linked → ✅, warning → ☣️, unlinked → ❌. Recompute Page badges from visible rows after every filter/search change.
- Use rounded custom Linked/Status/Custom menus with a visible chevron, a 🎛️ Filter Custom icon, a ↕️ Tăng/Giảm option icon, and correct light/dark colors. Center Search anything with lighter font weight.
- Render Bộ lọc and TÓM TẮT as centered semantic headings with readable Indigo colors and `font-weight: 750`.
- Use font-weight: 700 for bold dashboard text and chart axes. Use compact chart labels such as 2h30m.
- On screens up to 650px, start with the Views plot collapsed and the current value visible. Start expanded on larger screens. Use the toggle in both layouts.
- Keep the sidebar background continuous and align its controls to the chart on desktop; clear the offset at the 980px stack breakpoint.
- Use Vietnam time for automatic themes: dark from 19:00 through 05:59 and light from 06:00 through 18:59. Update the toggle, thumb, and track whenever the scheduled theme changes; keep the manual toggle available until the next schedule boundary.

## Client behavior

Allow only search, Linked/Status/Custom filters, visible badge recounting, one/two-column layout switching, Page expand/collapse, expand-all/collapse-all animation, theme toggle, safe links, and chart hover/focus. Tăng/Giảm keeps Reels with a positive or negative Views delta. Dưới 100 Views and Dưới 10 Views use verified raw Views strictly below the chosen threshold, including zero and excluding unavailable values. Add future options as explicit predicates. Layout switching is presentation-only, resets to one column on each new render, and never mutates report data, writes storage, calls a network endpoint, or changes JSON.

If there are no Pages/Reels, keep the header and KPI layout and show the fixed empty state. If rendering fails, report the failure and follow the fresh attachment rule in state-and-output.md.
