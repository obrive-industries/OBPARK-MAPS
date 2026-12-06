# Google Maps Integration Guide: Web vs Mobile Implementation Guide

## Executive Summary & Core Principle
While backend APIs (`/bookings/estimate`, `/bookings/create`, `/routing/directions`) and WebSocket tracking events (`tracking:join_job`, `job.location_update`) remain identical across clients, **Google Cloud Console security, API key restrictions, client SDKs, and device permissions are completely different between Web and Mobile.**

---

## ⚖️ Side-by-Side Comparison: Web vs Mobile App

| Requirement | Web App (`obpark.in` / `obpark-frontend`) | Mobile App (`obpark app`) |
| :--- | :--- | :--- |
| **GCP APIs to Enable** | • Maps JavaScript API<br>• Places API (New) | • Maps SDK for Android<br>• Maps SDK for iOS<br>• Places SDK for Android & iOS |
| **API Key Security** | **HTTP Referrer Restriction**:<br>`https://obpark.in/*`<br>`http://localhost:4000/*` | **App Fingerprint Restriction**:<br>• Android Package Name + SHA-1 Fingerprint<br>• iOS Bundle Identifier |
| **Pricing / Quota** | Web Map Loads: Free up to monthly credit limit | Mobile Map Loads: **Unlimited Free ($0)** |
| **Place Search Engine** | `@react-google-maps/api` or Google Places JS Library | Google Places SDK for Android / iOS |
| **Current Location** | Browser Geolocation API (`navigator.geolocation`) | Native OS GPS (`ACCESS_FINE_LOCATION` / CoreLocation) |
| **Turn-by-Turn Navigation** | Opens Google Maps in a new browser tab | Launches native Google Maps app via Intent (`google.navigation:q=lat,lng`) |

---

## 🛠️ Prerequisites Checklist

### 1. Common Prerequisite (Google Cloud Console — Shared)
Before touching either codebase, configure the GCP project:
1. Go to **Google Cloud Console** (`console.cloud.google.com`).
2. Link a Billing Account (unlocks the monthly free tier credit).
3. Under **APIs & Services ➔ Library**, enable these 5 APIs:
   - `Maps JavaScript API` *(for Web)*
   - `Places API (New)` *(for Web & Mobile)*
   - `Maps SDK for Android` *(for Mobile)*
   - `Maps SDK for iOS` *(for Mobile)*
   - `Geocoding API` *(Optional fallback)*
4. **Create 2 Separate API Keys** (Never use the same key for Web and Mobile):
   * **Key 1 (Web):** Restrict to *HTTP referrers* (`https://obpark.in/*`, `http://localhost:4000/*`).
   * **Key 2 (Mobile):** Restrict to *Android Package Name + SHA-1* and *iOS Bundle ID*.

---

## 💻 Case 1: Procedure for Web App (`obpark-frontend`)
*Location in codebase:* `components/ob-driver/book/BookDriverPage.tsx` & `components/ob-driver/book/OneWayForm.tsx`

### Step 1: Add Environment Variable
In `obpark-frontend/.env.local`:
```env
NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=AIzaSy...Your_Web_Restricted_Key
```

### Step 2: Install Web Google Maps Package
Run in `obpark-frontend`:
```bash
pnpm add @react-google-maps/api
```

### Step 3: Replace Static Image with Live Map
In `BookDriverPage.tsx`:
* Remove the static background image (`/Images/ob-driver/map-bg.png`).
* Replace with `<GoogleMap>` component from `@react-google-maps/api`.
* Default center to Delhi NCR (`{ lat: 28.6139, lng: 77.2090 }`).

### Step 4: Wire Autocomplete into the Booking Form
In `OneWayForm.tsx`:
* Wrap Pickup and Drop `<input>` fields with `<Autocomplete>` using `sessionToken`.
* When the user selects a place:
  1. Extract `lat`, `lng`, and `formatted_address`.
  2. Put a green pin on the background map for Pickup, red pin for Drop.
  3. Call `POST /bookings/estimate` to dynamically display the estimated fare and travel time on the form.

---

## 📱 Case 2: Procedure for Mobile App (`obpark app`)

### Step 1: Configure App Manifest & Permissions
* **Android (`AndroidManifest.xml`):**
  ```xml
  <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
  <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />

  <application>
      <meta-data
          android:name="com.google.android.geo.API_KEY"
          android:value="YOUR_ANDROID_MAPS_API_KEY"/>
  </application>
  ```
* **iOS (`Info.plist`):**
  ```xml
  <key>NSLocationWhenInUseUsageDescription</key>
  <string>ObPark needs your location to set pickup points and track your driver.</string>
  ```

### Step 2: Install Mobile Maps & Places Library
* In React Native: `pnpm add react-native-maps react-native-google-places-autocomplete`
* Or in Flutter: `flutter pub add google_maps_flutter google_places_autocomplete_text_field`

### Step 3: Implement Autocomplete with Session Tokens
* When the search bar opens, initialize an `AutocompleteSessionToken`.
* On place click, fetch coordinates using only the Essentials fields:
  `fields: ['geometry.location', 'formatted_address']`.

### Step 4: Interactive Ride Screen & Live Tracking
1. Show the driver marker and route polyline from `GET /routing/directions`.
2. Connect to the WebSocket (`wss://<obpark-maps-url>/tracking`) with event `tracking:join_job`.
3. Update the car icon position smoothly as `job.location_update` events arrive.
4. Add a "Call Driver" and "Cancel" button (`POST /bookings/:id/cancel`).

---

## 📋 Summary Matrix of Next Steps

| Step | Web Team (`obpark-frontend`) | Mobile App Team (`obpark app`) |
| :--- | :--- | :--- |
| **Prerequisite 1** | Get Web API Key (HTTP referrer restricted) | Get Android/iOS API Key (SHA-1 fingerprint restricted) |
| **Prerequisite 2** | Install `@react-google-maps/api` | Add location permissions in Manifest / Info.plist |
| **Code Target** | Replace `map-bg.png` in `BookDriverPage.tsx` | Create MapView screen with search bar overlay |
| **Form Wire-up** | Hook `OneWayForm.tsx` inputs to Google Autocomplete | Hook native search modal to Places SDK |
| **Backend Calls** | Call `POST /bookings/estimate` & `create` | Call `POST /bookings/estimate` & `create` |
