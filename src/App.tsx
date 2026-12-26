import { LocateOff, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BusInspector } from './components/BusInspector';
import { CameraControls, type CameraCommandType } from './components/CameraControls';
import { FlightInspector } from './components/FlightInspector';
import { PulseDot } from './components/FollowButton';
import { LineFilterBar } from './components/LineFilterBar';
import { StationDrawer } from './components/StationDrawer';
import { StreetcarInspector } from './components/StreetcarInspector';
import { TopBar } from './components/TopBar';
import { TrainInspector } from './components/TrainInspector';
import { TripPlanner } from './components/TripPlanner';
import { LINES, STATIONS_BY_ID, findNextBoardingTrain, planMartaTrip } from './data';
import { useTransitFeed } from './hooks/useTransitFeed';
import { AtlantaMap } from './map/AtlantaMap';
import type { BusLayer3D } from './map/BusLayer3D';
import { haversineMeters } from './map/trackMath';
import { getStreetcarSnapshotAt } from './map/StreetcarLayer3D';
import { CAMERA_BOUNDS, isInBox } from './shared/metro';
import { clearShareLink, parseShareLink } from './shareLink';
import type {
  BusVehicle,
  CameraPreset,
  MapThemeId,
  TrainArrivalPrediction,
  TransitLineId,
} from './shared/types';

const THEME_ORDER: MapThemeId[] = ['midnight', 'dusk', 'golden'];

/** The one thing open on the right side. A single value, so two panels can never collide. */
type Selection = { kind: 'train' | 'station' | 'bus' | 'flight' | 'streetcar'; id: string } | null;

const ALL_LINES_VISIBLE: Record<TransitLineId, boolean> = {
  RED: true,
  GOLD: true,
  BLUE: true,
  GREEN: true,
  STREETCAR: true,
};

const NO_ARRIVALS: TrainArrivalPrediction[] = [];

const GEO_TIMEOUT_MS = 15_000;
/** How long the dot on the map still counts as where the user is once fixes stop arriving. */
const GEO_FIX_FRESH_MS = 120_000;
const LOCATION_NOTICE_MS = 14_000;

/** Why the browser refused, in words: a refusal looks the same to the page whatever caused it. */
function locationBlockedText(): string {
  if (!window.isSecureContext) return 'Location only works over a secure (https) address.';
  if (/iPhone|iPad|iPod/.test(navigator.userAgent)) {
    return 'The phone refused location for this browser. In the Settings app, open Privacy & Security › Location Services, pick this browser (Safari is listed as “Safari Websites”) and choose While Using the App.';
  }
  return 'Location is blocked for this site. Allow it in your browser’s site settings, then tap again.';
}

/** Below Tailwind's md breakpoint, both side panels share the same bottom sheet slot. */
function isCompactViewport(): boolean {
  return window.matchMedia('(width < 48rem)').matches;
}

/** Phones and tablets, where the system back gesture is expected to close whatever is open. */
function usesBackToClose(): boolean {
  return window.matchMedia('(width < 48rem), (pointer: coarse)').matches;
}

/**
 * How many of our own history entries sit under the current one. Each open layer pushes one,
 * so the back gesture only ever walks back through entries and never has to add any.
 */
function historyLayerDepth(): number {
  const state: unknown = window.history.state;
  if (typeof state !== 'object' || state === null) return 0;
  const depth = (state as { atlwazeLayer?: unknown }).atlwazeLayer;
  return typeof depth === 'number' ? depth : 0;
}

/** What the page was opened on, when it was opened from a shared link. */
const SHARED = parseShareLink(window.location.search);

export default function App() {
  const [visibleLines, setVisibleLines] = useState(ALL_LINES_VISIBLE);
  const [showBuses, setShowBuses] = useState(true);
  const [showFlights, setShowFlights] = useState(SHARED?.kind === 'flight');
  const [show3DBuildings, setShow3DBuildings] = useState(true);
  const [theme, setTheme] = useState<MapThemeId>('midnight');

  // Track iOS/Android virtual keyboard height in --kb so bottom sheets lift cleanly above it.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const syncKb = () => {
      const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty('--kb', `${kb}px`);
    };
    syncKb();
    vv.addEventListener('resize', syncKb);
    vv.addEventListener('scroll', syncKb);
    return () => {
      vv.removeEventListener('resize', syncKb);
      vv.removeEventListener('scroll', syncKb);
      document.documentElement.style.removeProperty('--kb');
    };
  }, []);

  const [selection, setSelection] = useState<Selection>(SHARED && SHARED.kind !== 'trip' ? SHARED : null);
  const [isFollowing, setIsFollowing] = useState(false);
  /** Opened from a link to a vehicle that no feed has reported yet. Following starts once one does. */
  const [isFollowPending, setIsFollowPending] = useState(SHARED !== null && SHARED.kind !== 'trip');
  const stopFollow = useCallback(() => {
    setIsFollowing(false);
    setIsFollowPending(false);
  }, []);

  const [isPlannerOpen, setIsPlannerOpen] = useState(SHARED?.kind === 'trip');
  const [tripFromId, setTripFromId] = useState(SHARED?.kind === 'trip' ? SHARED.fromId : null);
  const [tripToId, setTripToId] = useState(SHARED?.kind === 'trip' ? SHARED.toId : null);
  // Memoized because the map refits its camera whenever this object changes.
  const plannedTrip = useMemo(
    () => (tripFromId && tripToId && tripFromId !== tripToId ? planMartaTrip(tripFromId, tripToId) : null),
    [tripFromId, tripToId],
  );

  const [cameraTarget, setCameraTarget] = useState<CameraPreset | null>(null);
  const [cameraCommand, setCameraCommand] = useState<{ type: CameraCommandType; nonce: number } | null>(null);
  const [userLocation, setUserLocation] = useState<{ lng: number; lat: number; accuracy?: number } | null>(null);
  const [locationStatus, setLocationStatus] = useState<'idle' | 'locating' | 'active' | 'error'>('idle');
  const geoWatchRef = useRef<number | null>(null);
  /** True while the watch is stopped only because the tab is in the background. */
  const isGeoPausedRef = useRef(false);
  /** The locate button was tapped and the camera has not flown to the fix it is waiting for. */
  const wantsGeoFlyRef = useRef(false);
  const geoStartedAtRef = useRef(0);
  /**
   * When the last fix arrived, 0 for never. Outlives a restarted watch, so a slow fix after a
   * short trip away from the tab is not shown as a failure, while an old position still is.
   */
  const lastGeoFixAtRef = useRef(0);
  /** A red button alone says nothing on a touch screen, so a refusal is spelled out. */
  const [locationNotice, setLocationNotice] = useState<{ text: string; detail?: string; id: number } | null>(null);
  const showLocationNotice = useCallback(
    (text: string, detail?: string) => setLocationNotice({ text, detail, id: Date.now() }),
    [],
  );

  useEffect(() => {
    if (locationNotice === null) return;
    const timer = window.setTimeout(() => setLocationNotice(null), LOCATION_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [locationNotice]);

  const flyToUser = useCallback((lng: number, lat: number) => {
    stopFollow();
    setCameraTarget({
      id: `user-${Date.now()}`,
      label: 'Your location',
      lng,
      lat,
      zoom: 15.2,
      pitch: 48,
      bearing: 0,
    });
  }, [stopFollow]);

  const stopGeoWatch = useCallback(() => {
    if (geoWatchRef.current === null) return;
    navigator.geolocation.clearWatch(geoWatchRef.current);
    geoWatchRef.current = null;
  }, []);

  /** Only ever one watch: a second one would keep the GPS on with nothing able to stop it. */
  const startGeoWatch = useCallback(() => {
    stopGeoWatch();
    geoStartedAtRef.current = Date.now();
    geoWatchRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const { longitude: lng, latitude: lat, accuracy } = pos.coords;
        if (!isInBox(CAMERA_BOUNDS, lng, lat)) {
          // The camera cannot go there, so a dot would never be seen. Tapping again retries.
          stopGeoWatch();
          wantsGeoFlyRef.current = false;
          lastGeoFixAtRef.current = 0;
          setUserLocation(null);
          setLocationStatus('error');
          showLocationNotice('You’re outside the Atlanta area this map covers.');
          return;
        }
        lastGeoFixAtRef.current = Date.now();
        setUserLocation({ lng, lat, accuracy });
        setLocationStatus('active');
        setLocationNotice(null);
        if (wantsGeoFlyRef.current) {
          wantsGeoFlyRef.current = false;
          flyToUser(lng, lat);
        }
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          stopGeoWatch();
          wantsGeoFlyRef.current = false;
          lastGeoFixAtRef.current = 0;
          setUserLocation(null);
          setLocationStatus('error');
          // The browser's own wording tells a phone-wide block from a per-site one.
          showLocationNotice(locationBlockedText(), error.message);
        } else if (Date.now() - lastGeoFixAtRef.current > GEO_FIX_FRESH_MS) {
          // The watch keeps trying; a later fix turns this back to active.
          setLocationStatus('error');
          showLocationNotice(
            lastGeoFixAtRef.current === 0
              ? 'Can’t find your location yet. Still trying…'
              : 'Can’t update your location. The dot may be out of date. Still trying…',
            error.message,
          );
        }
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: GEO_TIMEOUT_MS },
    );
  }, [flyToUser, stopGeoWatch, showLocationNotice]);

  // The GPS is the most expensive thing this page can leave running, so it stops with the tab.
  useEffect(() => {
    if (!('geolocation' in navigator)) return;
    const handleVisibility = () => {
      if (document.hidden) {
        if (geoWatchRef.current === null) return;
        stopGeoWatch();
        isGeoPausedRef.current = true;
      } else if (isGeoPausedRef.current) {
        isGeoPausedRef.current = false;
        startGeoWatch();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      stopGeoWatch();
    };
  }, [startGeoWatch, stopGeoWatch]);

  const handleLocateUser = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setLocationStatus('error');
      showLocationNotice('This browser can’t share your location.');
      return;
    }
    if (userLocation) {
      flyToUser(userLocation.lng, userLocation.lat);
      return;
    }
    wantsGeoFlyRef.current = true;
    // Still waiting on the first fix: a second tap must not restart the wait. Past the timeout
    // nothing is coming (a dismissed permission prompt answers neither way), so ask again.
    const isWaiting =
      locationStatus === 'locating' &&
      geoWatchRef.current !== null &&
      Date.now() - geoStartedAtRef.current < GEO_TIMEOUT_MS;
    if (isWaiting) return;
    setLocationStatus('locating');
    startGeoWatch();
  }, [userLocation, locationStatus, flyToUser, startGeoWatch, showLocationNotice]);

  const feed = useTransitFeed(showBuses, showFlights);
  const { trains, buses, flights } = feed;

  const originArrivals = tripFromId ? (feed.arrivalsByStation[tripFromId] ?? NO_ARRIVALS) : NO_ARRIVALS;
  const boardingTrain = useMemo(
    () => findNextBoardingTrain(plannedTrip, originArrivals, trains),
    [plannedTrip, originArrivals, trains],
  );

  const selectedTrainId = selection?.kind === 'train' ? selection.id : null;
  const selectedStationId = selection?.kind === 'station' ? selection.id : null;
  const selectedBusId = selection?.kind === 'bus' ? selection.id : null;
  const selectedFlightId = selection?.kind === 'flight' ? selection.id : null;
  const selectedStreetcarId = selection?.kind === 'streetcar' ? selection.id : null;
  const selectedTrain = trains.find((train) => train.id === selectedTrainId) ?? null;
  const selectedStation = selectedStationId ? (STATIONS_BY_ID[selectedStationId] ?? null) : null;
  const selectedBus = buses.find((bus) => bus.id === selectedBusId) ?? null;
  const selectedFlight = flights.find((flight) => flight.id === selectedFlightId) ?? null;
  const isPanelOpen =
    selectedTrainId !== null ||
    selectedStation !== null ||
    selectedBusId !== null ||
    selectedFlightId !== null ||
    selectedStreetcarId !== null;

  const isSelectedVehicleFound =
    selectedTrain !== null ||
    selectedBus !== null ||
    selectedFlight !== null ||
    (selectedStreetcarId !== null && getStreetcarSnapshotAt(selectedStreetcarId) !== null);
  useEffect(() => {
    if (!isFollowPending || !isSelectedVehicleFound) return;
    setIsFollowPending(false);
    setIsFollowing(true);
  }, [isFollowPending, isSelectedVehicleFound]);

  let followLabel: string | null = null;
  if (isFollowing && selectedTrain) {
    followLabel = `Train #${selectedTrain.id} · ${LINES[selectedTrain.line].name} → ${selectedTrain.destination}`;
  } else if (isFollowing && selectedBus) {
    followLabel = selectedBus.routeId
      ? `Bus Route ${selectedBus.routeId} · #${selectedBus.label}`
      : `Bus #${selectedBus.label}`;
  } else if (isFollowing && selectedFlight) {
    followLabel = `${selectedFlight.callsign} · ${selectedFlight.airline}`;
  } else if (isFollowing && selectedStreetcarId !== null) {
    const streetcar = getStreetcarSnapshotAt(selectedStreetcarId);
    if (streetcar) followLabel = `Atlanta Streetcar · ${streetcar.carNumber}`;
  }

  const trainCounts = useMemo(() => {
    const counts: Partial<Record<TransitLineId, number>> = {};
    for (const { line } of trains) counts[line] = (counts[line] ?? 0) + 1;
    return counts;
  }, [trains]);

  const select = useCallback((next: Selection) => {
    setSelection(next);
    stopFollow();
    if (next && isCompactViewport()) setIsPlannerOpen(false);
  }, [stopFollow]);

  // The map reports a click on empty space as null. That must not close another kind of panel.
  const handleMapSelectTrain = useCallback(
    (trainId: string | null) => {
      if (trainId !== null) select({ kind: 'train', id: trainId });
      else if (selectedTrainId !== null) select(null);
    },
    [select, selectedTrainId],
  );

  const handleMapSelectStation = useCallback(
    (stationId: string | null) => {
      if (stationId !== null) select({ kind: 'station', id: stationId });
      else if (selectedStationId !== null) select(null);
    },
    [select, selectedStationId],
  );

  const handleMapSelectBus = useCallback(
    (busId: string | null) => {
      if (busId !== null) select({ kind: 'bus', id: busId });
      else if (selectedBusId !== null) select(null);
    },
    [select, selectedBusId],
  );

  const handleMapSelectFlight = useCallback(
    (flightId: string | null) => {
      if (flightId !== null) select({ kind: 'flight', id: flightId });
      else if (selectedFlightId !== null) select(null);
    },
    [select, selectedFlightId],
  );

  const handleMapSelectStreetcar = useCallback(
    (streetcarId: string | null) => {
      if (streetcarId !== null) select({ kind: 'streetcar', id: streetcarId });
      else if (selectedStreetcarId !== null) select(null);
    },
    [select, selectedStreetcarId],
  );

  const focusStation = useCallback(
    (stationId: string) => {
      const station = STATIONS_BY_ID[stationId];
      if (!station) return;
      select({ kind: 'station', id: stationId });
      setCameraTarget({
        id: `station-${stationId}`,
        label: station.name,
        lng: station.lng,
        lat: station.lat,
        zoom: 15.2,
        pitch: 58,
        bearing: -18,
      });
    },
    [select],
  );

  const focusTrain = useCallback(
    (trainId: string) => {
      const train = trains.find(({ id }) => id === trainId);
      if (!train) return;
      select({ kind: 'train', id: trainId });
      setVisibleLines((lines) => (lines[train.line] ? lines : { ...lines, [train.line]: true }));
      setCameraTarget({
        id: `train-${trainId}`,
        label: `Train ${trainId}`,
        lng: train.lng,
        lat: train.lat,
        zoom: 15.2,
        pitch: 58,
        bearing: -18,
      });
    },
    [select, trains],
  );

  const busLayerRef = useRef<BusLayer3D | null>(null);
  /** From where the map draws the bus, or from its last report while it is not drawn. */
  const metersToNextStop = useCallback((bus: BusVehicle): number => {
    if (!bus.nextStop) return Infinity;
    const stop: [number, number] = [bus.nextStop.lng, bus.nextStop.lat];
    return (
      busLayerRef.current?.getBusMetersToStop(bus.id, stop) ??
      haversineMeters([bus.lng, bus.lat], stop)
    );
  }, []);

  const focusBus = useCallback(
    (busId: string) => {
      const bus = buses.find(({ id }) => id === busId);
      if (!bus) return;
      select({ kind: 'bus', id: busId });
      setCameraTarget({
        id: `bus-${busId}`,
        label: `Bus ${bus.label}`,
        lng: bus.lng,
        lat: bus.lat,
        zoom: 15.6,
        pitch: 60,
        bearing: bus.bearing,
      });
    },
    [select, buses],
  );

  const pickPreset = (preset: CameraPreset) => {
    stopFollow();
    // A new object each time, so picking the same view twice flies there twice.
    setCameraTarget({ ...preset });
  };

  const sendCameraCommand = (type: CameraCommandType) => {
    if (type === 'reset') stopFollow();
    setCameraCommand((previous) => ({ type, nonce: (previous?.nonce ?? 0) + 1 }));
  };

  const toggleLine = (line: TransitLineId) => {
    const isHiding = visibleLines[line];
    setVisibleLines({ ...visibleLines, [line]: !isHiding });
    const selectedLine = selectedStreetcarId !== null ? 'STREETCAR' : selectedTrain?.line;
    if (isHiding && selectedLine === line) select(null);
  };

  const toggleBuses = () => {
    setShowBuses(!showBuses);
    if (showBuses && selectedBusId !== null) select(null);
  };

  const toggleFlights = () => {
    setShowFlights(!showFlights);
    if (showFlights && selectedFlightId !== null) select(null);
  };

  const openPlanner = () => {
    setIsPlannerOpen(true);
    if (isCompactViewport()) select(null);
  };

  const clearTrip = useCallback(() => {
    setTripFromId(null);
    setTripToId(null);
  }, []);

  // Closing only hides the planner. The route stays on the map until "Clear Route".
  const closePlanner = useCallback(() => setIsPlannerOpen(false), []);

  // Escape and the back gesture peel one layer at a time: chase cam, right panel, then planner.
  // The chase only counts while its pill is showing: a vehicle that has dropped out of the feed
  // leaves nothing on screen for a back press to close.
  const isChaseShown = followLabel !== null;
  const layerCount = (isChaseShown ? 1 : 0) + (selection ? 1 : 0) + (isPlannerOpen ? 1 : 0);
  const peelLayers = useCallback(
    (howMany: number) => {
      let left = howMany;
      if (left > 0 && isChaseShown) {
        stopFollow();
        left -= 1;
      }
      if (left > 0 && selection) {
        setSelection(null);
        stopFollow();
        left -= 1;
      }
      if (left > 0 && isPlannerOpen) closePlanner();
    },
    [isChaseShown, selection, isPlannerOpen, closePlanner, stopFollow],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') peelLayers(1);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [peelLayers]);

  // The shared link stays in the address bar while what it names is open, so a reload (or a phone
  // that dropped the tab) comes back to it. After that it would only name the wrong thing.
  const isShowingShared =
    SHARED?.kind === 'trip'
      ? tripFromId === SHARED.fromId && tripToId === SHARED.toId
      : SHARED !== null && selection?.kind === SHARED.kind && selection.id === SHARED.id;
  const isLinkSpentRef = useRef(false);
  useEffect(() => {
    if (!isShowingShared) isLinkSpentRef.current = true;
    if (isLinkSpentRef.current) clearShareLink();
  }, [isShowingShared]);

  // Each open layer has a history entry of its own, pushed while the tap that opened it is still
  // fresh. Going back then only walks through entries. It never pushes one from the popstate
  // path: Chrome treats entries added without a tap as a back-button trap and skips past them.
  const layersRef = useRef({ count: layerCount, peel: peelLayers });
  /** True between our own history.go() and the popstate it causes. */
  const isRewindingRef = useRef(false);
  const rewindTimerRef = useRef<number | undefined>(undefined);
  const syncHistoryRef = useRef(() => {
    if (isRewindingRef.current) return;
    const depth = historyLayerDepth();
    const wanted = usesBackToClose() ? layersRef.current.count : 0;
    for (let next = depth + 1; next <= wanted; next += 1) {
      window.history.pushState({ atlwazeLayer: next }, '');
    }
    if (wanted < depth) {
      // Closed from the page, or left over from a reload: step back out of our entries.
      isRewindingRef.current = true;
      window.history.go(wanted - depth);
      // No popstate means those entries are not really there. Stop claiming them.
      rewindTimerRef.current = window.setTimeout(() => {
        isRewindingRef.current = false;
        window.history.replaceState(null, '');
        // A layer opened during the wait was skipped above; give it its entry now.
        syncHistoryRef.current();
      }, 1500);
    }
  });

  useEffect(() => {
    layersRef.current = { count: layerCount, peel: peelLayers };
    syncHistoryRef.current();
  }, [layerCount, peelLayers]);

  useEffect(() => {
    const handlePopState = () => {
      // Entries further down still carry the link the page was opened with.
      if (isLinkSpentRef.current) clearShareLink();
      if (isRewindingRef.current) {
        isRewindingRef.current = false;
        window.clearTimeout(rewindTimerRef.current);
        syncHistoryRef.current();
        return;
      }
      const extra = layersRef.current.count - historyLayerDepth();
      // Back: close what the entries we left stood for. Forward into entries whose layers are
      // gone: step back out of them.
      if (extra > 0) layersRef.current.peel(extra);
      else if (extra < 0) syncHistoryRef.current();
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Keep the screen awake while riding along with the chase cam.
  useEffect(() => {
    if (!isFollowing || !('wakeLock' in navigator)) return;
    let sentinel: WakeLockSentinel | null = null;
    let isDone = false;
    const acquire = async () => {
      if (document.hidden || (sentinel && !sentinel.released)) return;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (isDone) void next.release();
        else sentinel = next;
      } catch {
        // Refused (battery saver, no permission): the chase cam still works.
      }
    };
    // The browser drops the lock whenever the tab is hidden.
    const handleVisibility = () => void acquire();
    void acquire();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      isDone = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      void sentinel?.release();
    };
  }, [isFollowing]);

  return (
    <main className="relative h-dvh w-screen overflow-hidden bg-zinc-950 font-sans text-zinc-100">
      <div className="absolute inset-0">
        <AtlantaMap
          trains={trains}
          buses={buses}
          flights={flights}
          visibleLines={visibleLines}
          showBuses={showBuses}
          showFlights={showFlights}
          show3DBuildings={show3DBuildings}
          theme={theme}
          trainStyle="neon-bullet"
          selectedTrainId={selectedTrainId}
          followTrainId={isFollowing ? selectedTrainId : null}
          selectedBusId={selectedBusId}
          followBusId={isFollowing ? selectedBusId : null}
          selectedFlightId={selectedFlightId}
          followFlightId={isFollowing ? selectedFlightId : null}
          selectedStreetcarId={selectedStreetcarId}
          followStreetcarId={isFollowing ? selectedStreetcarId : null}
          selectedStationId={selectedStationId}
          plannedTrip={plannedTrip}
          boardingTrain={boardingTrain}
          lastUpdated={feed.lastUpdated}
          cameraPresetTarget={cameraTarget}
          cameraCommand={cameraCommand}
          onSelectTrain={handleMapSelectTrain}
          onSelectStation={handleMapSelectStation}
          onSelectBus={handleMapSelectBus}
          busLayerRef={busLayerRef}
          onSelectFlight={handleMapSelectFlight}
          onSelectStreetcar={handleMapSelectStreetcar}
          userLocation={userLocation}
          onStopFollow={stopFollow}
        />
      </div>

      <TopBar
        feed={feed}
        showBuses={showBuses}
        isPlannerOpen={isPlannerOpen}
        isPanelOpen={isPanelOpen}
        hasRoute={plannedTrip !== null}
        onPickStation={focusStation}
        onFocusTrain={focusTrain}
        onTogglePlanner={() => (isPlannerOpen ? closePlanner() : openPlanner())}
        onPickPreset={pickPreset}
      />

      {followLabel !== null && (
        <FollowBanner label={followLabel} isPlannerOpen={isPlannerOpen} onStop={stopFollow} />
      )}

      {locationNotice !== null && (
        <LocationNotice
          key={locationNotice.id}
          text={locationNotice.text}
          detail={locationNotice.detail}
          isBelowFollowPill={followLabel !== null}
          isPlannerOpen={isPlannerOpen}
          onDismiss={() => setLocationNotice(null)}
        />
      )}

      {isPlannerOpen && (
        <TripPlanner
          fromId={tripFromId}
          toId={tripToId}
          trip={plannedTrip}
          boardingTrain={boardingTrain}
          buses={buses}
          metersToNextStop={metersToNextStop}
          lastUpdated={feed.lastUpdated}
          onChangeFrom={setTripFromId}
          onChangeTo={setTripToId}
          onSelectTrain={focusTrain}
          onSelectBus={focusBus}
          onClear={clearTrip}
          onClose={closePlanner}
        />
      )}

      {selectedTrainId !== null && (
        <TrainInspector
          key={selectedTrainId}
          trainId={selectedTrainId}
          train={selectedTrain}
          feedReach={feed.railReach}
          lastUpdated={feed.lastUpdated}
          isFollowing={isFollowing}
          onToggleFollow={() => setIsFollowing((following) => !following)}
          onSelectStation={focusStation}
          onClose={() => select(null)}
        />
      )}

      {selectedBusId !== null && (
        <BusInspector
          key={selectedBusId}
          busId={selectedBusId}
          bus={selectedBus}
          feedReach={feed.busReach}
          metersToNextStop={metersToNextStop}
          isFollowing={isFollowing}
          onToggleFollow={() => setIsFollowing((following) => !following)}
          onClose={() => select(null)}
        />
      )}

      {selectedFlightId !== null && (
        <FlightInspector
          key={selectedFlightId}
          flightId={selectedFlightId}
          flight={selectedFlight}
          feedReach={feed.flightReach}
          isFollowing={isFollowing}
          onToggleFollow={() => setIsFollowing((following) => !following)}
          onClose={() => select(null)}
        />
      )}

      {selectedStreetcarId !== null && (
        <StreetcarInspector
          key={selectedStreetcarId}
          streetcarId={selectedStreetcarId}
          isFollowing={isFollowing}
          onToggleFollow={() => setIsFollowing((following) => !following)}
          onClose={() => select(null)}
        />
      )}

      {selectedStation && (
        <StationDrawer
          key={selectedStation.id}
          station={selectedStation}
          arrivals={feed.arrivalsByStation[selectedStation.id] ?? NO_ARRIVALS}
          trains={trains}
          lastUpdated={feed.lastUpdated}
          isLoading={feed.isLoading}
          isOffline={feed.isRailOffline}
          onSelectTrain={focusTrain}
          onPlanFrom={(stationId) => {
            setTripFromId(stationId);
            openPlanner();
          }}
          onPlanTo={(stationId) => {
            setTripToId(stationId);
            openPlanner();
          }}
          onClose={() => select(null)}
        />
      )}

      <CameraControls
        isFollowPillShown={followLabel !== null}
        locationStatus={locationStatus}
        onLocateUser={handleLocateUser}
        onCommand={sendCameraCommand}
      />

      <LineFilterBar
        visibleLines={visibleLines}
        trainCounts={trainCounts}
        showBuses={showBuses}
        showFlights={showFlights}
        show3DBuildings={show3DBuildings}
        theme={theme}
        hiddenOnMobile={isPanelOpen || isPlannerOpen}
        onToggleLine={toggleLine}
        onToggleBuses={toggleBuses}
        onToggleFlights={toggleFlights}
        onToggle3DBuildings={() => setShow3DBuildings((shown) => !shown)}
        onSelectTheme={setTheme}
        onCycleTheme={() =>
          setTheme((current) => THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length])
        }
      />
    </main>
  );
}

interface FollowBannerProps {
  /** What the chase cam is on, e.g. "Bus Route 110 · #1422". */
  label: string;
  isPlannerOpen: boolean;
  onStop: () => void;
}

/** Centered in the space the side panels leave free. */
function FollowBanner({ label, isPlannerOpen, onStop }: FollowBannerProps) {
  return (
    <div
      className={`pointer-events-none fixed inset-x-3 top-[72px] z-20 flex justify-center md:right-[392px] md:top-[116px] min-[90rem]:left-[592px] min-[90rem]:top-4 ${
        isPlannerOpen ? 'md:left-[392px]' : 'md:left-4'
      }`}
    >
      <div
        role="status"
        className="glass animate-drop pointer-events-auto flex min-w-0 items-center gap-2.5 rounded-full py-1.5 pl-4 pr-1.5 text-sm font-semibold text-zinc-100"
      >
        <PulseDot />
        <span className="truncate">Following {label}</span>
        <button
          type="button"
          onClick={onStop}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white/10 px-3 text-[13px] transition-colors hover:bg-white/20 active:bg-white/25 pointer-coarse:h-10"
        >
          <X className="size-3.5 md:hidden" aria-hidden />
          <kbd className="hidden rounded bg-black/40 px-1.5 py-0.5 font-sans text-[11px] text-zinc-300 md:block">
            Esc
          </kbd>
          Stop
        </button>
      </div>
    </div>
  );
}

interface LocationNoticeProps {
  text: string;
  /** The browser's own error text, when it gave one. */
  detail?: string;
  isBelowFollowPill: boolean;
  isPlannerOpen: boolean;
  onDismiss: () => void;
}

/**
 * Sits where the "Following" pill does, or just under it. Raised over the top bar's panels: the
 * headways panel opens in the same place, and an alert must not end up behind it.
 */
function LocationNotice({ text, detail, isBelowFollowPill, isPlannerOpen, onDismiss }: LocationNoticeProps) {
  return (
    <div
      className={`pointer-events-none fixed inset-x-3 z-50 flex justify-center md:right-[392px] min-[90rem]:left-[592px] ${
        isBelowFollowPill
          ? 'top-[128px] md:top-[172px] min-[90rem]:top-[72px]'
          : // Below the preset chips, which sit right under the top bar.
            'top-[calc(7.25rem+env(safe-area-inset-top))] md:top-[116px] min-[90rem]:top-4'
      } ${isPlannerOpen ? 'md:left-[392px]' : 'md:left-4'}`}
    >
      <div
        role="alert"
        className="glass animate-drop pointer-events-auto flex max-w-md items-center gap-3 rounded-2xl py-2 pl-4 pr-2 text-sm font-medium text-zinc-100"
      >
        <LocateOff className="size-4 shrink-0 text-rose-400" aria-hidden />
        <span className="min-w-0 flex-1">
          {text}
          {detail && <span className="mt-0.5 block text-xs text-zinc-400">Browser says: {detail}</span>}
        </span>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="grid size-9 shrink-0 place-items-center rounded-full text-zinc-300 transition-colors hover:bg-white/10 active:bg-white/15 pointer-coarse:size-11"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}
