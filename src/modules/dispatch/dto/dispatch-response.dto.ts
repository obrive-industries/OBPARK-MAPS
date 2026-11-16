/**
 * dispatch-response.dto.ts
 *
 * Defines the response contract and candidate structure for the
 * Proximity Dispatch Engine.
 */

export interface CandidateCoordinates {
  longitude: number;
  latitude: number;
}

export interface GeoSearchEntry {
  crewId: string;
  distanceKm: number;
  coordinates: CandidateCoordinates;
}

export interface NearbyCrewResult {
  status: "success";
  origin: {
    latitude: number;
    longitude: number;
  };
  radiusKm: number;
  totalFound: number;
  candidates: GeoSearchEntry[];
}

// Module 9: one online crew member and their latest GPS position.
export interface OnlineCrewLocation {
  crewId: string;
  latitude: number;
  longitude: number;
}

// Module 9: response of GET /dispatch/active-drivers.
export interface ActiveDriversResponseDto {
  status: "success";
  totalOnline: number;
  drivers: OnlineCrewLocation[];
}

// Module 9: live position of one crew member (GET /dispatch/crew/:crewId/location).
export type CrewLocationResult =
  | { crewId: string; online: false }
  | {
      crewId: string;
      online: true;
      latitude: number;
      longitude: number;
      lastPing: string; // ISO time of the last GPS ping
    };

// Specification naming aliases
export type DispatchCandidate = GeoSearchEntry;
export type DispatchResponseDto = NearbyCrewResult;
