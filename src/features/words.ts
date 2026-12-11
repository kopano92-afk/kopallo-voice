import { zoneName } from "./localTime";

/** How a time zone is named to a learner: "South African time", or a short name like "EST". */
export function zoneLabel(ms: number, zone: string): string {
  if (zone === "Africa/Johannesburg") return "South African time";
  return `${zoneName(ms, zone)} time`;
}
