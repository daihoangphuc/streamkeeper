import { useEnsureLiveEvents } from "@/hooks/use-live-events";

export default function LiveEventsBridge() {
  useEnsureLiveEvents(true);
  return null;
}
