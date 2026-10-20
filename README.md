# OBPARK Real-Time Location & Maps Microservice

**Service:** `obpark-location-service`  
**Port:** `3002`  
**Tech Stack:** NestJS, Socket.io (WebSockets), Redis (In-Memory Geospatial Index), Axios, OSRM (Open Source Routing Machine)

---

## 1. Introduction

`obpark-location-service` is an ultra-lightweight, dedicated microservice engineered to handle high-frequency real-time spatial operations for the OBPARK ecosystem:

- **GPS Telemetry Ingestion (`LocationGateway`):** Ingests driver/crew coordinates every 3 seconds into Redis in-memory storage without touching relational database disks.
- **Proximity Dispatch Engine (`DispatchEngine`):** Executes sub-10ms 5km radius searches using Redis native `GEOSEARCH` to match customers with nearest available crew.
- **Live Customer Tracking (`TrackingGateway`):** Streams driver location coordinates to customer order rooms (`job_{jobId}`) in real time.
- **Route Calculation (`RoutingService`):** Fetches driving geometry, road distances, and estimated arrival times from OSRM with in-memory route caching.

---

## 2. Prerequisites: Initializing Redis

This service requires a running Redis instance to store in-memory geospatial indexes and 15-second driver heartbeats. Choose **either Option 1 or Option 2**:

### Option 1: Local Docker Container (Recommended if you have Docker Desktop)
Run this single command in your terminal to start a lightweight Redis container:

```bash
docker run -d -p 6379:6379 --name obpark-redis redis:alpine
```

*Verification:*  
To check if Redis is running:
```bash
docker ps
```
Your `.env` already defaults to this local instance (`REDIS_HOST=localhost`, `REDIS_PORT=6379`).

---

### Option 2: Free Cloud Redis (Zero Installation — No Docker Needed)
If you do not have Docker or local Redis installed, use a 100% free cloud instance:

1. Go to **[Upstash.com](https://upstash.com)** or **[Aiven.io](https://aiven.io)** and create a free account.
2. Click **Create Database** (Select Region closest to India, e.g., Mumbai or Singapore).
3. Copy the provided connection string (`rediss://default:xxxx@xxxx.upstash.io:6379`).
4. Paste it into your `.env` file:
   ```env
   REDIS_URL=rediss://default:YOUR_PASSWORD@YOUR_ENDPOINT.upstash.io:6379
   ```

---

## 3. Quick Start & Execution

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment (`.env`)
Verify the `.env` file in the root directory:
```env
PORT=3002
NODE_ENV=development

# Redis Connection (Option 1: Local Docker)
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=

# Or Option 2: Cloud Redis URL
# REDIS_URL=rediss://default:password@host:6379

# Shared JWT Secret
JWT_ACCESS_SECRET=9878777b31a7fc0226961f24014447c86097d19a5b1cdcec29b2e96ab3f73f6df2e0cd68300f1ef9ab2185f3e7c294f6c6cc6c2efca23dba4eccae9828efffca

# OSRM Free Public Engine
ROUTING_API_URL=http://router.project-osrm.org/route/v1/driving
```

### 3. Start the Development Server
```bash
npm run start:dev
```
The microservice will boot on `http://localhost:3002`.

---

## 4. Visual Testing (No Frontend Build Required)

A complete visual testbench with an interactive Leaflet map is included:

1. Simply double-click **`simulator.html`** or open it in any web browser (`file:///.../simulator.html`).
2. **Driver Simulation:** Choose a route (e.g., *CP Outer Circle*) and click **Start 3s Telemetry Loop** to start streaming live coordinates.
3. **Live Tracking:** Navigate to the *Live Tracking* tab and join a job room (`job_delhi_501`) to watch the vehicle move in real time.
4. **Dispatch Proximity:** Click anywhere on the map to set a pickup pin and click **Execute Redis GEOSEARCH** to find drivers within 5km.

---
