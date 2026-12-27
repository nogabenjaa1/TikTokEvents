# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Solo TikTok LIVE streamers (Spanish-speaking, likely LatAm) who buy a license and run the control panel themselves during their own broadcast — on the streaming machine or a second device — while an OBS browser-source overlay shows the live game to viewers. No agencies or multi-account operators today; one license maps to one streamer.

## Product Purpose

Gives a solo TikTok LIVE streamer an all-in-one control panel that turns viewers' TikTok gifts into real-time interactive mini-games, mirrored live on an OBS overlay for the audience to watch. Success is a streamer running an engaging, glitch-free interactive segment mid-broadcast without needing multiple separate tools.

## Positioning

One license bundles four distinct gift-driven game modes — King of the Throne, Zubastinis, Elimination, Color Says — under a single control panel and overlay, instead of a streamer stitching together separate single-purpose gift-game tools. The pitch is breadth of the bundled game suite, not raw connection reliability (though reliability is still a hard requirement, see Product Principles).

## Operating Context

- The streamer opens the control panel in a browser (same machine as the stream, or a second device/monitor) and logs in with a license key.
- A second browser source is added to OBS pointed at the overlay URL (`?overlay=true&key=...`); it mirrors live game state for the stream audience and has no controls of its own.
- Real TikTok LIVE gift/like events stream in via `tiktok-live-connector` and drive game state server-side, broadcast to both panel and overlay over Socket.io.
- Color Says is the one mode with no TikTok connection dependency — it's played straight from its own screen/segment.

## Capabilities and Constraints

- **Four game modes**, each with its own timer/state machine on the backend:
  - **King of the Throne (Rey del Trono):** race to be the last/target gifter before time runs out, with an insta-win gift and a "snipe" extension window.
  - **Zubastinis:** top-3 gifters by total coins within a fixed window, optional minimum coin threshold, tiebreak round on a tie for first.
  - **Elimination (Eliminación):** viewers join by sending a specific gift; rounds randomly eliminate one joined participant at a time (with a reveal/roulette animation) until a winner remains; supports a rejoin window.
  - **Color Says:** standalone color-guess dice mini-game; a configurable "pair bias" toggle is a paid upsell (PRO: fixed-intensity toggle; VIP: same toggle with a 0–100% intensity slider), admin-only additionally gets an exclusive Safe Mode panel. Regular/trial licenses always get a fair roll.
- **Multi-tenant backend:** one `Tenant` instance per active license, each with its own isolated Socket.io room — licenses never see each other's state or TikTok connection.
- **Licensing is admin-issued OR self-serve payment.** The admin (today, one person: `notbenjaa1`) can still hand-issue/extend license keys from the License Manager panel, but streamers can also buy or renew their own plan (Monthly/Annual/Lifetime) and optionally add the PRO/VIP Color Says addon through a self-serve Stripe checkout form in the control panel (Monthly and Annual are auto-renewing subscriptions; all three plans offer a 14-day card trial), with no admin involvement. License durations: day / week / month / annual / lifetime (day/week are admin-only, not offered in the self-serve store).
- **One active device per license by default:** logging in elsewhere kicks the prior session out with a visible notice; a license can be explicitly flagged "multi-device" (todopoderosa) to lift this, intended for the owner, not paying customers.
- **Navigation:** areas by streamer task — Inicio; Directo (Juegos incl. Color Says, Alertas y chat, Metas y tiempo, Overlays de OBS); Herramientas (Descargas, Radar de huevos — a public Roblox "Steal an Egg" radar fed by users' own Windows scout, see `backend/lib/radar.js`); Cuenta (Mi plan, Tema); Administración (admin only). URLs are unchanged from the earlier module layout.
- **Theming:** one master design for the whole panel plus one streamer-chosen accent color (three presets or a custom color, kept legible by automatic limits), with Dark (default), Light or Auto appearance. OBS overlays keep their own pastel look tinted by that same accent, synced over Socket.io.
- **Live-connection resilience:** the backend retries the TikTok LIVE connection every ~3s while a username is set, independent of the operator pressing Start, so a dropped connection recovers without manual intervention.

## Brand Commitments

- Name: **TikTok Concurso**.
- All UI copy is in **Spanish**, written for a Spanish-speaking (likely LatAm) creator audience — future surfaces default to Spanish, not English.
- Voice is playful and gamer-leaning: emoji-forward mode labels (👑 🏆 💀 🎲) and energetic, all-caps action copy ("ENTRAR", "CREAR LICENCIA").
- Visual direction: **one master theme, standard premium** — the craft bar of Linear, Raycast, Stripe and Vercel, executed straight (no themed costume), with the arcade personality carried by type weight and the accent, never by ornament. No multiple skins or materials.

## Evidence on Hand

A pricing/membership screen exists in-app (`frontend/src/Membership.jsx`, plans + Color Says addons). No testimonials, case studies, external marketing pricing page, press, or other proof assets exist in the repo. Future work must not fabricate any of these.

## Product Principles

1. **One license, four games.** The bundled suite's breadth is the pitch — new work should extend or polish the shared panel/overlay, not fragment into single-game side tools.
2. **Live-connection resilience over game polish.** The backend auto-retries the TikTok LIVE connection continuously; every game must degrade gracefully on a flaky connection rather than strand the streamer mid-broadcast.
3. **Panel and overlay are one shared truth.** The operator-facing control panel and the OBS-facing overlay are separate surfaces that must never visually disagree about current game state.
4. **Self-serve payment, admin-issued trust for edge cases.** Streamers buy and renew their own plan and Color Says addon through the Stripe checkout form, no admin involvement required; the admin panel remains for manual overrides (comps, corrections, disputes) rather than as the primary path.
5. **Spanish-first, LatAm creator voice.** Copy, tone, and any new surface default to Spanish and to the energetic, emoji-forward register already established.
