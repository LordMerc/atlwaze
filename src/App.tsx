import { X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BusInspector } from './components/BusInspector';
import { CameraControls, type CameraCommandType } from './components/CameraControls';
import { FlightInspector } from './components/FlightInspector';
import { LineFilterBar } from './components/LineFilterBar';
import { StationDrawer } from './components/StationDrawer';
import { StreetcarInspector } from './components/StreetcarInspector';
import { TopBar } from './components/TopBar';
import { PulseDot, TrainInspector } from './components/TrainInspector';
import { TripPlanner } from './components/TripPlanner';
import { LINES, STATIONS_BY_ID, findNextBoardingTrain, planMartaTrip } from './data';
import { useTransitFeed } from './hooks/useTransitFeed';
import { AtlantaMap } from './map/AtlantaMap';
import { getStreetcarSnapshotAt } from './map/StreetcarLayer3D';
import type {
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

/** Below Tailwind's md breakpoint, both side panels share the same bottom sheet slot. */
function isCompactViewport(): boolean {
  return window.matchMedia('(width < 48rem)').matches;
}

export default function App() {
  const [visibleLines, setVisibleLines] = useState(ALL_LINES_VISIBLE);
  const [showBuses, setShowBuses] = useState(true);
  const [showFlights, setShowFlights] = useState(false);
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

  const [selection, setSelection] = useState<Selection>(null);
  const [isFollowing, setIsFollowing] = useState(false);

  const [isPlannerOpen, setIsPlannerOpen] = useState(false);
  const [tripFromId, setTripFromId] = useState<string | null>(null);
  const [tripToId, setTripToId] = useState<string | null>(null);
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

  useEffect(() => {
    return () => {
      if (geoWatchRef.current !== null && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(geoWatchRef.current);
      }
    };
  }, []);

  const handleLocateUser = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setLocationStatus('error');
      return;
    }
    if (userLocation) {
      setIsFollowing(false);
      setCameraTarget({
        id: `user-${Date.now()}`,
        label: 'Your location',
        lng: userLocation.lng,
        lat: userLocation.lat,
        zoom: 15.2,
        pitch: 48,
        bearing: 0,
      });
      return;
    }
    setLocationStatus('locating');
    let flew = false;
    geoWatchRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const next = {
          lng: pos.coords.longitude,
          lat: pos.coords.latitude,
          accuracy: pos.coords.accuracy,
        };
        setUserLocation(next);
        setLocationStatus('active');
        if (!flew) {
          flew = true;
          setIsFollowing(false);
          setCameraTarget({
            id: `user-${Date.now()}`,
            label: 'Your location',
            lng: next.lng,
            lat: next.lat,
            zoom: 15.2,
            pitch: 48,
            bearing: 0,
          });
        }
      },
      () => {
        setLocationStatus('error');
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 15_000 },
    );
  }, [userLocation]);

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
    setIsFollowing(false);
    if (next && isCompactViewport()) setIsPlannerOpen(false);
  }, []);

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

  const stopFollow = useCallback(() => setIsFollowing(false), []);

  const pickPreset = (preset: CameraPreset) => {
    setIsFollowing(false);
    // A new object each time, so picking the same view twice flies there twice.
    setCameraTarget({ ...preset });
  };

  const sendCameraCommand = (type: CameraCommandType) => {
    if (type === 'reset') setIsFollowing(false);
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

  const closePlanner = useCallback(() => {
    setIsPlannerOpen(false);
    clearTrip();
  }, [clearTrip]);

  // Escape peels back one layer at a time: chase cam, then the right panel, then the planner.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isFollowing) setIsFollowing(false);
      else if (selection) setSelection(null);
      else if (isPlannerOpen) closePlanner();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFollowing, selection, isPlannerOpen, closePlanner]);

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

      {isPlannerOpen && (
        <TripPlanner
          fromId={tripFromId}
          toId={tripToId}
          trip={plannedTrip}
          boardingTrain={boardingTrain}
          buses={buses}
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
        isPanelOpen={isPanelOpen}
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
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white/10 px-3 text-[13px] transition-colors hover:bg-white/20 pointer-coarse:h-10"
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
