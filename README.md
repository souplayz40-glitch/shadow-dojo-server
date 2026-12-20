# Shadow Dojo II: Reborn — Worldwide PvP Server (v2.3.0)

Host this lightweight Node.js WebSocket server once (for free on Render.com, Railway, or Fly.io) to give every player a real online account, ELO belt rank, global leaderboard, live friend requests, and real-time worldwide 1v1 PvP!

## Free 3-Minute Deploy on Render.com (Recommended)
1. Upload the files in this folder (`server.js`, `package.json`, `render.yaml`) to a new GitHub repository.
2. Go to https://render.com → **New** → **Web Service** → connect your GitHub repo.
3. Choose the **Free** plan, Build Command `npm install`, Start Command `npm start`, and click **Create Web Service**.
4. Copy your live URL (e.g., `https://shadow-dojo-worldwide.onrender.com`).
5. Open **Shadow Dojo II: Reborn** on every player's phone → tap **WORLDWIDE ONLINE** → paste `wss://shadow-dojo-worldwide.onrender.com` into the **Server URL** bar → **Connect & Sign Up**!

## Run Locally on PC / Termux
```bash
npm install
npm start
```
Then connect using `ws://<your-ip>:3000`.
