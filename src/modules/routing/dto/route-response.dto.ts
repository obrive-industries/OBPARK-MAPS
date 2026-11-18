export interface RouteResponseDto {
  status: "success";
  cached: boolean;
  isFallback: boolean;
  distanceMeters: number;
  distanceKm: number;
  durationSeconds: number;
  durationMinutes: number;
  geometry: {
    type: "LineString";
    coordinates: Array<[number, number]>;
  };
}
