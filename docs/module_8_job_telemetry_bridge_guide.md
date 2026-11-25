# Engineering Specification & Implementation Guide: Module 8 — JobTelemetryBridgeModule

**Component:** State Mapping, Job-Room Binding & Live Telemetry Bridge  
**Target Repository:** `obpark-maps` (Port 3002)  
**Primary Integration Endpoints:**
- `POST /tracking/bind-job` (Internal HTTP: binds driver `crewId` to `jobId` in Redis)
- `POST /tracking/release-job` (Internal HTTP: unbinds driver when trip completes/cancels)
- `WS /location` (Automatic lookup of active job during 3s GPS pings)
- `WS /tracking` (Live room relay to `room:job_{jobId}`)
**Authentication Scheme:** Bearer Token via `MAPS_INTERNAL_API_KEY` (Internal HTTP) & JWT (WebSockets)  
**Target Audience:** Software Engineering Interns / Junior Developers  

---

## 1. System Context & Purpose (The "Why")

In high-frequency real-time mapping systems, drivers transmit GPS pings **every 3 seconds**. 

However, a mobile driver app on bad cellular networks often does not send the `jobId` with every single ping (to conserve packet size or because background GPS location trackers only emit raw `{ lat, lng, speed }`). Furthermore, querying the database every 3 seconds to check *"What job is this driver doing?"* would overwhelm PostgreSQL.

**Module 8 (`JobTelemetryBridgeModule`)** solves this problem using an in-memory **Redis Active Job State Bridge**:
1. When a driver accepts a booking on `obpark-backend`, the backend calls `POST /tracking/bind-job` on `obpark-maps`.
2. `obpark-maps` writes a fast in-memory key: `crew:active_job:<crewId> = jobId` (with a 24-hour TTL).
3. Whenever that driver transmits a location ping on `ws://localhost:3002/location`, the gateway checks Redis in **sub-millisecond time**:
   - If the driver has an active job, coordinates are **automatically relayed** into the Socket.io room `job_{jobId}` on `ws://localhost:3002/tracking`.
4. When the booking completes or is cancelled, `POST /tracking/release-job` deletes the key from Redis, stopping telemetry broadcast immediately.

```
┌────────────────────────────────────────────────────────┐
│ obpark-backend (Port 3001)                             │
│ Driver Rajesh accepts booking                          │
└──────────────────────────┬─────────────────────────────┘
                           │
                           │ HTTP POST /tracking/bind-job
                           │ Header: Authorization: Bearer <MAPS_INTERNAL_API_KEY>
                           │ Payload: { "crewId": "crew_rajesh_99", "jobId": "job_123" }
                           ▼
┌────────────────────────────────────────────────────────┐
│ obpark-maps (Port 3002) - JobTelemetryBridge           │
│                                                        │
│ 1. InternalAuthGuard verifies internal API key         │
│ 2. Sets Redis key: crew:active_job:crew_rajesh_99      │
│    Value: "job_123" (TTL: 86400s)                      │
└──────────────────────────┬─────────────────────────────┘
                           │
       ════════════════════╪════════════════════
                           │ Every 3 seconds
                           ▼
┌────────────────────────────────────────────────────────┐
│ ObCrew Driver App (Phone in Rajesh's car)              │
│ Emits WS: 'crew:location_ping' (lat, lng)              │
└──────────────────────────┬─────────────────────────────┘
                           │
                           │ ws://localhost:3002/location
                           ▼
┌────────────────────────────────────────────────────────┐
│ LocationGateway (obpark-maps)                          │
│                                                        │
│ 1. Ingests (lat, lng), updates Redis GEO               │
│ 2. Checks Redis: GET crew:active_job:crew_rajesh_99    │
│    └── Found: "job_123"                                │
│ 3. Fires EventEmitter2: 'job.location_update'          │
└──────────────────────────┬─────────────────────────────┘
                           │
                           │ In-Process Bridge Event
                           ▼
┌────────────────────────────────────────────────────────┐
│ TrackingGateway (obpark-maps)                          │
│                                                        │
│ Emits WS: 'tracking:crew_location'                     │
│ Target Room: "job_123"                                 │
└──────────────────────────┬─────────────────────────────┘
                           │
                           │ ws://localhost:3002/tracking
                           ▼
┌────────────────────────────────────────────────────────┐
│ Customer App / Web Browser                             │
│ Subscribed to "job_123" -> Marker moves live on map!   │
└────────────────────────────────────────────────────────┘
```

---

## 2. Component Structure & File Manifest

All additions are implemented cleanly inside `src/modules/tracking/` in `obpark-maps`:

```
c:\practicals\next_js_projects\obrive\obpark-maps\src\modules\tracking\
├── dto/
│   ├── bind-job.dto.ts             <-- (NEW: Request payload for binding job)
│   ├── release-job.dto.ts          <-- (NEW: Request payload for releasing job)
│   ├── join-job.dto.ts             <-- (Existing)
│   └── crew-location-broadcast.dto.ts <-- (Existing)
├── tracking.controller.ts          <-- (NEW: REST controller for bind/release)
├── tracking.service.ts             <-- (Updated: Redis bind/release logic)
├── tracking.gateway.ts             <-- (Existing: Room broadcasts)
└── tracking.module.ts              <-- (Updated: Register controller)
```

And one enhancement inside `src/modules/location/location.gateway.ts` to read the active job from Redis.

---

## 3. Step-by-Step Implementation Instructions

---

### Step 1: Create Request DTOs

Create `bind-job.dto.ts`:

**File:** `src/modules/tracking/dto/bind-job.dto.ts`
```typescript
import { IsNotEmpty, IsString, IsUUID } from 'class-validator';

export class BindJobDto {
  @IsString()
  @IsNotEmpty()
  crewId: string;

  @IsUUID(4, { message: 'jobId must be a valid UUID v4' })
  @IsNotEmpty()
  jobId: string;
}
```

Create `release-job.dto.ts`:

**File:** `src/modules/tracking/dto/release-job.dto.ts`
```typescript
import { IsNotEmpty, IsString } from 'class-validator';

export class ReleaseJobDto {
  @IsString()
  @IsNotEmpty()
  crewId: string;
}
```

---

### Step 2: Implement Redis State Methods in `TrackingService`

Open `src/modules/tracking/tracking.service.ts` and add Redis state management:

```typescript
// 1. Inject RedisService into TrackingService constructor
constructor(
  private readonly configService: ConfigService,
  private readonly redisService: RedisService, // <-- Inject RedisService
) {}

private readonly ACTIVE_JOB_PREFIX = 'crew:active_job:';
private readonly ACTIVE_JOB_TTL_SECONDS = 86400; // 24 hours

/**
 * Binds a crew member to an active job in Redis.
 * Called internally when crew accepts an order.
 */
async bindActiveJob(crewId: string, jobId: string): Promise<void> {
  const client = this.redisService.getClient();
  const key = `${this.ACTIVE_JOB_PREFIX}${crewId}`;

  // Store in Redis with 24-hour expiration
  await client.set(key, jobId, 'EX', this.ACTIVE_JOB_TTL_SECONDS);
  this.logger.log(`Bound crew [${crewId}] to active job [${jobId}] in Redis`);
}

/**
 * Retrieves the currently active jobId for a crew member from Redis.
 * Returns null if the crew member is idle / unassigned.
 */
async getActiveJobForCrew(crewId: string): Promise<string | null> {
  const client = this.redisService.getClient();
  const key = `${this.ACTIVE_JOB_PREFIX}${crewId}`;
  return client.get(key);
}

/**
 * Removes the crew member's active job binding when trip completes or cancels.
 */
async releaseActiveJob(crewId: string): Promise<void> {
  const client = this.redisService.getClient();
  const key = `${this.ACTIVE_JOB_PREFIX}${crewId}`;
  await client.del(key);
  this.logger.log(`Released active job for crew [${crewId}]`);
}
```

---

### Step 3: Implement REST Endpoints in `TrackingController`

Create `tracking.controller.ts` protected by `InternalAuthGuard`:

**File:** `src/modules/tracking/tracking.controller.ts`
```typescript
import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { TrackingService } from './tracking.service';
import { BindJobDto } from './dto/bind-job.dto';
import { ReleaseJobDto } from './dto/release-job.dto';
import { InternalAuthGuard } from '../dispatch/guards/internal-auth.guard';

@Controller('tracking')
@UseGuards(InternalAuthGuard)
export class TrackingController {
  constructor(private readonly trackingService: TrackingService) {}

  @Post('bind-job')
  @HttpCode(HttpStatus.OK)
  async bindJob(@Body() dto: BindJobDto) {
    await this.trackingService.bindActiveJob(dto.crewId, dto.jobId);
    return {
      status: 'success',
      message: `Crew ${dto.crewId} bound to job ${dto.jobId}`,
      timestamp: new Date().toISOString(),
    };
  }

  @Post('release-job')
  @HttpCode(HttpStatus.OK)
  async releaseJob(@Body() dto: ReleaseJobDto) {
    await this.trackingService.releaseActiveJob(dto.crewId);
    return {
      status: 'success',
      message: `Active job released for crew ${dto.crewId}`,
      timestamp: new Date().toISOString(),
    };
  }
}
```

---

### Step 4: Register Controller in `TrackingModule`

Open `src/modules/tracking/tracking.module.ts` and add `TrackingController` and `RedisModule`:

```typescript
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TrackingGateway } from './tracking.gateway';
import { TrackingService } from './tracking.service';
import { TrackingController } from './tracking.controller';
import { RedisModule } from '../../redis/redis.module';

@Module({
  imports: [ConfigModule, RedisModule],
  controllers: [TrackingController],
  providers: [TrackingGateway, TrackingService],
  exports: [TrackingService],
})
export class TrackingModule {}
```

---

### Step 5: Update `LocationGateway` to Bridge Telemetry Automatically

Open `src/modules/location/location.gateway.ts` inside `handleLocationPing()`:

Right after saving the coordinates to Redis via `updateDriverLocation()`:

```typescript
// 1. Ingest coordinate into Redis GEO and update 15s heartbeat
await this.redisService.updateDriverLocation(crewId, latitude, longitude);

// 2. Resolve active jobId:
// First check if payload explicitly sent jobId; if not, look up in Redis state bridge!
let activeJobId = dto.jobId;
if (!activeJobId) {
  activeJobId = (await this.trackingService.getActiveJobForCrew(crewId)) || undefined;
}

// 3. If the driver has an active job, forward the telemetry immediately into the customer room!
if (activeJobId && this.eventEmitter) {
  const broadcast: CrewLocationBroadcastDto = {
    jobId: activeJobId,
    crewId,
    latitude,
    longitude,
    heading: dto.heading ?? 0,
    speed: dto.speed ?? 0,
    timestamp: dto.timestamp || new Date().toISOString(),
  };

  // Emits in-process event; TrackingGateway picks it up and sends to room:job_{jobId}
  this.eventEmitter.emit(JOB_LOCATION_UPDATE_EVENT, broadcast);
}
```

---

## 4. Verification & Testing Playbook for Interns

Developers working on Module 8 can verify the entire bridge using `curl` and `simulator.html`:

### Step 1: Start `obpark-maps`
```bash
cd c:\practicals\next_js_projects\obrive\obpark-maps
npm run start:dev
```

### Step 2: Bind a Driver to a Test Job via REST Call
Simulate `obpark-backend` assigning `job_123` to `crew_driver_101`:

```bash
curl -X POST http://localhost:3002/tracking/bind-job \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer obpark_production_internal_secret_key_32chars_min" \
  -d '{
    "crewId": "crew_driver_101",
    "jobId": "a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab"
  }'
```

**Expected Response (HTTP 200 OK):**
```json
{
  "status": "success",
  "message": "Crew crew_driver_101 bound to job a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab",
  "timestamp": "2026-10-30T14:10:00.000Z"
}
```

---

### Step 3: Open `simulator.html` in Two Browser Windows

1. **Window 1 (The Customer View):**
   - Navigate to the **"Live Tracking"** tab.
   - Enter Job ID: `a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab`
   - Click **"Join Job Room"** (Status turns green: Subscribed).

2. **Window 2 (The Driver View):**
   - Navigate to the **"Driver Telemetry"** tab.
   - Set Crew ID: `crew_driver_101`
   - **Leave Active Job ID BLANK!** *(This tests the Redis State Bridge).*
   - Click **"Start 3s Telemetry Loop"**.

3. **Verification Result:**
   - Look at Window 1 (Customer View).
   - Even though the driver did not specify a Job ID in their ping, the customer map marker starts moving automatically!
   - This proves the Redis Active Job State Bridge successfully routed the telemetry based on server state.

---

### Step 4: Release the Job
Simulate the trip completing:

```bash
curl -X POST http://localhost:3002/tracking/release-job \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer obpark_production_internal_secret_key_32chars_min" \
  -d '{
    "crewId": "crew_driver_101"
  }'
```
- In Window 1, verify that customer tracking updates stop immediately.

---

## 5. Security & Invariant Checklist

| Invariant | Description | Verification Method |
| :--- | :--- | :--- |
| **1. Zero Database Read in GPS Loop** | Resolving `activeJobId` must take `< 0.5ms` via Redis `GET`; never call PostgreSQL in the 3s loop | `client.get('crew:active_job:<id>')` |
| **2. Internal Security** | Public users without `MAPS_INTERNAL_API_KEY` cannot call `/tracking/bind-job` | `InternalAuthGuard` returns HTTP 401 |
| **3. UUID Validation** | `jobId` must be a valid UUID v4 format to prevent invalid room names | `IsUUID(4)` validation |
| **4. Auto-Expiry** | If a server crashes and never releases the job, the key expires after 24 hours | Redis `EX 86400` TTL |
