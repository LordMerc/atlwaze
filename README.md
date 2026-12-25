# ATLWAZE

Live 3D Atlanta MARTA transit map inspired by [subwaze.io](https://subwaze.io/), built with **MapLibre GL JS**, **Three.js**, **React**, and **Express**.

## Features
- **Live 3D MARTA Rail** (Red, Gold, Blue, Green) with glowing Neon Bullet trains, comet tails, station arrival countdowns, headway/bunching alerts, and Follow-a-Train 3D chase cam
- **Live 3D MARTA Buses** via MARTA's open GTFS-RT feeds (`vehiclepositions.pb` + `tripupdates.pb`), snapped to real GTFS road shapes with next-stop highlights & Follow-a-Bus chase cam
- **3D Atlanta Streetcar** gliding around the Downtown / Sweet Auburn loop with all 12 stops
- **3D Atlanta Landmarks** — Mercedes-Benz Stadium, Bank of America Plaza, Westin Peachtree Plaza, SkyView Atlanta, King & Queen Towers, and Hartsfield-Jackson ATC Tower
- **Optional Live ATL Flights** (toggleable in the dock) with 3D aircraft & Flight Inspector
- **Point-to-Point MARTA Rail Trip Planner** with per-leg line colors, transfer guidance, live next-train ETAs, and connecting buses at your destination
- **Shareable links** — send a link that opens the map following one train, bus, streetcar or flight, or showing a planned trip
- **Sky & Atmosphere Themes** — Neon Midnight, Peachtree Dusk, Golden Hour ATL
- **WASD + Q/E + R/F** smooth desktop camera controls & native swipeable mobile bottom sheets

## Self-Hosting with Dockhand / Docker Compose

1. Point **Dockhand** at this GitHub repository (it will automatically detect `docker-compose.yml`).
2. Add your free MARTA Rail API key from [developerservices.itsmarta.com](https://developerservices.itsmarta.com/) in Dockhand's **Environment Variables**:
   ```env
   MARTA_API_KEY=your_marta_api_key
   ```
   *(Optional: without a key, rail trains run in realistic timetable-simulated mode while live MARTA buses work out of the box.)*
3. Deploy! The single container serves both the frontend and `/api/*` on port **`3001`** (change host port via `PORT`).

### Local Docker Run
```bash
cp .env.example .env
# add MARTA_API_KEY=... to .env
docker compose up -d --build
```

### Local Development
```bash
pnpm install
pnpm dev
```
Open `http://localhost:5173`.
