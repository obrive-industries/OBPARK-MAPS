/** Internal event name. LocationGateway emits it and TrackingGateway listens for it. */
export const JOB_LOCATION_UPDATE_EVENT = "job.location_update";

/**
 * Data for both the internal event and the outbound `tracking:crew_location` message.
 * It's built on the server from an already-validated LocationPingDto, so it has no validators.
 */
export class CrewLocationBroadcastDto {
  jobId: string;
  crewId: string;
  latitude: number;
  longitude: number;
  heading?: number;
  speed?: number;
  timestamp: string; // ISO 8601
}

/** Internal event name for job status changes. Whatever receives the status from core backend emits it. */
export const JOB_STATUS_UPDATE_EVENT = "job.status_update";

export class JobStatusBroadcastDto {
  jobId: string;
  status: string;
  timestamp: string; // ISO 8601
}
