# OBPARK Customer Side — Maps & Journey Integration Guide

> [!IMPORTANT]
> **Architecture Summary:**
> The OBPARK Customer journey combines **client-side Google Maps / Places SDK** (for address search and map rendering) with **high-performance backend microservices** (`obpark-backend` for pricing/dispatch and `obpark-maps` for OSRM route geometry and real-time WebSocket telemetry).

---

## **End-to-End Customer Maps Journey Flowchart**

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer (App)
    participant GPS as Google Places SDK (Client)
    participant Core as obpark-backend (:3001)
    participant Maps as obpark-maps (:3002)
    actor D as Driver / Mechanic

    Note over C,GPS: 1. Address Search & Destination Selection
    C->>GPS: Types location in search bar
    GPS-->>C: Returns place details (lat, lng, address)

    Note over C,Core: 2. Route Preview & Fare Calculation
    C->>Core: POST /bookings/estimate (pickup & drop lat/lng)
    Core-->>C: Returns distanceKm, durationMinutes, base fare, surge, final fare
    C->>Maps: GET /routing/directions (pickup & drop lat/lng)
    Maps-->>C: Returns GeoJSON LineString coordinates (draws blue route on map)

    Note over C,Core: 3. Booking Confirmation (Instant or Scheduled)
    C->>Core: POST /bookings/create (with optional scheduledAt)
    Core-->>C: Returns bookingId + 4-digit startOtp (Status: PENDING or SCHEDULED)

    Note over C,Maps: 4. Real-time Live Driver Tracking
    D->>Core: POST /bookings/:id/accept
    C->>Maps: WS /tracking: emit 'tracking:join_job' { jobId: bookingId }
    loop High Frequency GPS Streaming
        D->>Maps: Driver GPS telemetry ping
        Maps-->>C: WS event 'job.location_update' { lat, lng, heading } (car moves on map)
    end

    Note over C,D: 5. Physical Meetup & Trip Execution
    D->>Core: POST /bookings/:id/arrive
    Core-->>C: Push Notification: "Chauffeur has arrived at pickup"
    C->>D: Verbally gives 4-digit startOtp
    D->>Core: POST /bookings/:id/start { otp: "1234" }
    D->>Core: POST /bookings/:id/complete
    Core-->>C: Trip Completed -> Triggers Rating & Invoice
```

---

## 📌 Phase 1: Address Search & Geocoding (Client-Side)

> [!NOTE]
> **Client Responsibility:** Address search and autocomplete are powered by the **Google Places SDK for Android / iOS** (or Google Places API web service) directly on the mobile app.

### Implementation Checklist
1. **Places Autocomplete Widget:** Embed search bar with filter for India (`country: 'in'`).
2. **Retrieve Coordinates:** On place selection, extract:
   * `formatted_address`
   * `geometry.location.lat`
   * `geometry.location.lng`
3. **Current Location:** Use device native GPS (`Geolocation.getCurrentPosition`) for the initial "Pickup" pin.

---

## 📌 Phase 2: Route Preview, Distance, Duration & Fare Estimation

Before the customer confirms the booking, they preview the road route, estimated arrival time, and dynamic fare.

### 1. Fare & ETA Estimation (`POST /bookings/estimate`)
* **Endpoint:** `POST https://ob-park-backend.onrender.com/bookings/estimate`
* **Auth:** Bearer Token (`CUSTOMER` role)
* **Request Body:**
  ```json
  {
    "serviceType": "DRIVER",
    "pickupLat": 28.6315,
    "pickupLng": 77.2167,
    "dropoffLat": 28.5562,
    "dropoffLng": 77.1000
  }
  ```
* **Success Response (`200 OK`):**
  ```json
  {
    "serviceType": "DRIVER",
    "distanceKm": 18.5,
    "durationMinutes": 35,
    "standardFare": 377.50,
    "surgeMultiplier": 1.25,
    "surgeAmount": 47.19,
    "surgeReason": "Peak evening commute hours",
    "surgeEvaluationStatus": "COMPLETE",
    "surgeBreakdown": {
      "timeMultiplier": 1.25,
      "demandMultiplier": 1.0,
      "adminMultiplier": 1.0
    },
    "estimatedFare": 425.00
  }
  ```
* **Notes:**
  * For roadside mechanic (`serviceType: "MECHANIC"`), `dropoffLat` and `dropoffLng` can be omitted (mechanic charges a fixed visiting fee of ₹250).

---

### 2. Route Polyline Geometry (`GET /routing/directions`)
* **Endpoint:** `GET https://<obpark-maps-url>/routing/directions`
* **What it does:** Fetches the actual road line geometry calculated via OSRM to draw the road path on the map.
* **Query Parameters:**
  * `originLat`: Pickup latitude
  * `originLng`: Pickup longitude
  * `destLat`: Drop-off latitude
  * `destLng`: Drop-off longitude
* **Success Response (`200 OK`):**
  ```json
  {
    "status": "success",
    "cached": true,
    "distanceKm": 18.5,
    "durationMinutes": 35,
    "geometry": {
      "type": "LineString",
      "coordinates": [
        [77.2167, 28.6315],
        [77.2172, 28.6305],
        [77.2185, 28.6290],
        [77.1000, 28.5562]
      ]
    }
  }
  ```
* **Client Map Rendering:**
  Convert the `coordinates` array `[longitude, latitude]` into LatLng points and draw a `Polyline` with `#00E5FF` (cyan) or `#074139` (deep green) on the Google Maps view.

---

### 3. Nearby Online Fleet / Radar View (`GET /mechanic/dispatch/candidates`)
* **Endpoint:** `GET https://ob-park-backend.onrender.com/mechanic/dispatch/candidates`
* **Purpose:** Queries Redis GEO index for online, verified crew within a radius (e.g. 5–10 km).
* **Query Parameters:** `latitude=28.6315&longitude=77.2167&radiusKm=5`
* **Response Array:**
  ```json
  [
    {
      "crewId": "c210de23-457e-4efa-9820-cd37b29648d5",
      "serviceType": "MECHANIC",
      "distanceKm": 1.8,
      "avgRating": 4.9
    }
  ]
  ```

---

## 📌 Phase 3: Booking Placement (Instant vs Scheduled Pickup)

The booking endpoint handles both **Instant Dispatches** (searching for nearby drivers immediately) and **Scheduled Pickups** (booked for later).

### 1. Instant Booking (`POST /bookings/create`)
* **Endpoint:** `POST https://ob-park-backend.onrender.com/bookings/create`
* **Request Body:**
  ```json
  {
    "serviceType": "DRIVER",
    "pickupAddress": "Gate 2, Connaught Place, New Delhi",
    "pickupLat": 28.6315,
    "pickupLng": 77.2167,
    "dropoffAddress": "Terminal 3, IGI Airport, New Delhi",
    "dropoffLat": 28.5562,
    "dropoffLng": 77.1000
  }
  ```
* **Success Response (`201 Created`):**
  ```json
  {
    "id": "b7891cf2-e325-4fc1-a987-9876543210ab",
    "bookingCode": "OB-849201",
    "status": "PENDING",
    "startOtp": "5194",
    "estimatedFare": 425.00,
    "createdAt": "2026-11-27T18:00:00.000Z"
  }
  ```

---

### 2. Scheduled Pickup (`POST /bookings/create` with `scheduledAt`)
* **Request Body:**
  ```json
  {
    "serviceType": "DRIVER",
    "pickupAddress": "Tower B, Cyber City, Gurugram",
    "pickupLat": 28.4950,
    "pickupLng": 77.0895,
    "dropoffAddress": "Terminal 3, IGI Airport, New Delhi",
    "dropoffLat": 28.5562,
    "dropoffLng": 77.1000,
    "scheduledAt": "2026-11-28T09:30:00.000Z"
  }
  ```
* **Success Response (`201 Created`):**
  ```json
  {
    "id": "s1234cf2-e325-4fc1-a987-9876543210cd",
    "bookingCode": "OB-993821",
    "status": "SCHEDULED",
    "startOtp": "8204",
    "estimatedFare": 450.00,
    "scheduledAt": "2026-11-28T09:30:00.000Z"
  }
  ```

> [!WARNING]
> **Scheduled Booking Rules:**
> 1. `scheduledAt` must be at least **45 minutes in advance** of the current time. If less than 45 minutes, the API returns `400 Bad Request`.
> 2. The booking remains in `SCHEDULED` status until **25 minutes prior to pickup**, at which point the backend BullMQ worker auto-promotes it to `PENDING` and broadcasts to nearby chauffeurs.

---

## 📌 Phase 4: Real-Time Live Driver Tracking (WebSocket /tracking)

Once a driver accepts the booking (`status: ACCEPTED`), the customer app connects to the real-time tracking WebSocket to watch the driver's vehicle move on the map.

### 1. WebSocket Connection Setup
* **URL:** `wss://<obpark-maps-url>/tracking`
* **Authentication:** Handshake auth token:
  ```javascript
  import { io } from 'socket.io-client';

  const socket = io('https://<obpark-maps-url>/tracking', {
    auth: {
      token: customerAccessToken, // JWT from login
    },
    transports: ['websocket'],
  });
  ```

### 2. Join the Trip Tracking Room
Emit `tracking:join_job` with the `bookingId`:
```javascript
socket.emit('tracking:join_job', { jobId: bookingId });
```

### 3. Listen to Real-Time Location Updates
```javascript
socket.on('job.location_update', (data) => {
  console.log('Driver Location:', data);
  // data = {
  //   jobId: "b7891cf2-e325-4fc1-a987-9876543210ab",
  //   latitude: 28.6300,
  //   longitude: 77.2150,
  //   heading: 145.0, // Degrees rotation for car icon
  //   speed: 32.5,    // km/h
  //   timestamp: "2026-11-27T18:05:12.000Z"
  // }

  // Update driver vehicle marker position on map smoothly
  animateMarkerTo(driverMarker, data.latitude, data.longitude, data.heading);
});
```

### 4. Listen to Job Status Transitions
```javascript
socket.on('job.status_update', (data) => {
  // data = { jobId: "...", status: "ARRIVED" | "IN_PROGRESS" | "COMPLETED" }
  if (data.status === 'ARRIVED') {
    showToast("Your chauffeur has arrived at the pickup location!");
  } else if (data.status === 'IN_PROGRESS') {
    transitionToInTripScreen();
  } else if (data.status === 'COMPLETED') {
    transitionToRatingAndInvoiceScreen();
  }
});
```

---

## 📌 Phase 5: Trip Status Inspection & Fallback Polling (`GET /bookings/:id`)

If the customer disconnects from the internet or restarts the app, call the REST API to restore the exact state of the trip:

* **Endpoint:** `GET https://ob-park-backend.onrender.com/bookings/:id`
* **Response Details:**
  ```json
  {
    "id": "b7891cf2-e325-4fc1-a987-9876543210ab",
    "bookingCode": "OB-849201",
    "status": "ACCEPTED",
    "startOtp": "5194",
    "pickupAddress": "Gate 2, Connaught Place, New Delhi",
    "pickupLat": 28.6315,
    "pickupLng": 77.2167,
    "dropoffAddress": "Terminal 3, IGI Airport, New Delhi",
    "dropoffLat": 28.5562,
    "dropoffLng": 77.1000,
    "estimatedFare": 425.00,
    "finalFare": null,
    "crewProfile": {
      "id": "c210de23-457e-4efa-9820-cd37b29648d5",
      "serviceType": "DRIVER",
      "avgRating": 4.85,
      "user": {
        "fullName": "Rajesh Kumar",
        "phoneNumber": "+91 98765 43210",
        "profilePictureUrl": "https://storage.googleapis.com/.../profile.jpg"
      }
    }
  }
  ```

---

## 📌 Phase 6: Post-Trip Quality, Rating & Cancellation

### 1. Customer Rates Crew (`POST /bookings/:id/rate`)
* **Endpoint:** `POST https://ob-park-backend.onrender.com/bookings/:id/rate`
* **Request Body:**
  ```json
  {
    "score": 5,
    "comment": "Driver was polite, drove safely, and on time."
  }
  ```

### 2. Pre-Trip Cancellation (`POST /bookings/:id/cancel`)
* **Allowed:** When status is `PENDING`, `SCHEDULED`, `ACCEPTED`, or `ARRIVED` (blocked once `IN_PROGRESS`).
* **Request Body:**
  ```json
  {
    "reason": "Changed my travel plans"
  }
  ```

### 3. Customer Files Incident / Safety Report (`POST /bookings/:id/incident`)
* **Endpoint:** `POST https://ob-park-backend.onrender.com/bookings/:id/incident`
* **Request Body:**
  ```json
  {
    "type": "SAFETY_ISSUE",
    "description": "Driver was speeding above the highway limit."
  }
  ```

---

## 📋 Comprehensive API Contract Reference Table

| # | Action | HTTP / Protocol | Endpoint / Event | Role | Backend File Reference |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | Address Search & Pins | Client SDK | Google Places Autocomplete | Customer | Client-Side Google SDK |
| **2** | Fare & ETA Estimate | `POST` | `/bookings/estimate` | Customer | `obpark-backend/src/modules/booking/booking.controller.ts:44` |
| **3** | Route Polyline Geometry | `GET` | `/routing/directions` | Public / Customer | `obpark-maps/src/modules/routing/routing.controller.ts:19` |
| **4** | Nearby Crew Radar | `GET` | `/mechanic/dispatch/candidates` | Customer | `obpark-backend/src/modules/mechanic/dispatch/mechanic-dispatch.controller.ts:78` |
| **5** | Instant / Scheduled Booking | `POST` | `/bookings/create` | Customer | `obpark-backend/src/modules/booking/booking.controller.ts:67` |
| **6** | Trip History & Active State | `GET` | `/bookings/my` & `/bookings/:id` | Customer | `obpark-backend/src/modules/booking/booking.controller.ts:190, 205` |
| **7** | Real-Time Driver GPS | `WS` | `/tracking` ➔ `job.location_update` | Customer | `obpark-maps/src/modules/tracking/tracking.gateway.ts:73, 114` |
| **8** | Pre-Trip Cancel | `POST` | `/bookings/:id/cancel` | Customer | `obpark-backend/src/modules/booking/booking.controller.ts:150` |
| **9** | Rate Chauffeur / Mechanic | `POST` | `/bookings/:id/rate` | Customer | `obpark-backend/src/modules/booking/booking.controller.ts:170` |
| **10** | File Safety / Fare Dispute | `POST` | `/bookings/:id/incident` | Customer | `obpark-backend/src/modules/quality/quality-loop.controller.ts:62` |
