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
  status: 'success';
  origin: {
    latitude: number;
    longitude: number;
  };
  radiusKm: number;
  totalFound: number;
  candidates: GeoSearchEntry[];
}

// Specification naming aliases
export type DispatchCandidate = GeoSearchEntry;
export type DispatchResponseDto = NearbyCrewResult;
