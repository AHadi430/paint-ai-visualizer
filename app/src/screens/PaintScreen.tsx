import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  cleanUpPhoto,
  detectSurfaces,
  editSurface,
  findSurface,
  freshUrl,
  maskUrlFor,
  renderPaint,
  transferSurfaces,
} from '../api';
import {
  BrushIcon,
  CameraIcon,
  CloseIcon,
  CompareIcon,
  EraserIcon,
  MinusIcon,
  PlusIcon,
  RollerIcon,
  ShareIcon,
  SparkleIcon,
  TapIcon,
  TrashIcon,
  UndoIcon,
} from '../components/Icons';
import { PhotoButtons, PhotoEmptyState } from '../components/PhotoPicker';
import { PhotoStage } from '../components/PhotoStage';
import { ScreenHeader } from '../components/ScreenHeader';
import { ShadePicker } from '../components/ShadePicker';
import { Sheet } from '../components/Sheet';
import { successFeedback, tapFeedback } from '../lib/haptics';
import { highlightUrl, maskContains, maskOverlap } from '../lib/mask';
import { loadSession, saveSession } from '../lib/session';
import { shareOrSave } from '../lib/share';
import type { Photo, Point, Scheme, Shade, Stroke, Wall } from '../types';

type Props = {
  photo?: Photo;
  uploading: boolean;
  onPickPhoto: (file: File) => void;
  /** The photo was replaced by a cleaned-up version of itself. */
  onPhotoReplaced: (photo: Photo) => void;
  shades: Shade[];
  favorites: Set<string>;
  /** Shade chosen elsewhere ("Try on my wall"), applied to the next wall. */
  pendingShade?: Shade;
  onPendingUsed: () => void;
  onHome: () => void;
  notify: (message: string) => void;
};

type Tool = 'tap' | 'edges' | 'erase';

/** The work on a photo, kept so it survives a reload (lib/session). */
type SavedWork = {
  photoId: string;
  original?: Photo;
  walls: Wall[];
  wallCounter: number;
  schemes: Scheme[];
  activeId: string;
  history: { schemes: Scheme[]; activeId: string }[];
  selectedId?: string;
  tool: Tool;
  strokes: Stroke[];
  brushOp: 'add' | 'remove';
  brushSize: number;
  undoableEdges: string[];
  /** Still finding the walls, or painting a change, when saved. */
  detecting: boolean;
  rendering: boolean;
};

const SCHEME_IDS = ['a', 'b', 'c'];
const MAX_SCHEMES = SCHEME_IDS.length;

const BRUSH_ADD = '#2fbf71';
const BRUSH_REMOVE = '#ff3b30';

/** Download and decode an image before it is shown. */
function preload(url: string): Promise<void> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      image.decode().then(resolve, resolve);
    };
    image.onerror = () => resolve();
    image.src = url;
  });
}

/** Friendly kind of surface from the detector's label. */
function kindOf(type: string) {
  const label = type.toLowerCase();

  if (label.includes('ceiling')) return 'Ceiling';
  if (label.includes('column') || label.includes('pillar')) return 'Column';
  if (label.includes('balcony') || label.includes('parapet')) return 'Balcony';
  if (label.includes('facade')) return 'Facade';
  return 'Wall';
}

/** Detector labels for a whole building's outside. */
const isBuilding = (type: string) => /facade|exterior|building/i.test(type);

/**
 * A part's "colour" when it is to be left as in the photo, even where
 * the surface under it is painted (e.g. stone cladding on a facade).
 * The backend renders "original" as the photo itself.
 */
const UNPAINTED: Shade = {
  code: 'unpainted',
  name: 'Unpainted',
  hex: 'original',
  category: '',
  range: '',
};

const isUnpainted = (shade?: Shade) => shade?.code === UNPAINTED.code;

/** Background for a colour dot: hatched when left unpainted. */
const dotBackground = (shade?: Shade) =>
  !shade
    ? 'transparent'
    : isUnpainted(shade)
      ? 'repeating-linear-gradient(45deg, #fff 0 3px, #d6d0de 3px 6px)'
      : shade.hex;

/** "Wall 1", "Wall 2", "Ceiling": numbered only when a kind repeats. */
function wallNames(walls: Wall[]) {
  const totals = new Map<string, number>();
  walls.forEach((wall) => totals.set(wall.kind, (totals.get(wall.kind) ?? 0) + 1));

  const seen = new Map<string, number>();
  const names = new Map<string, string>();

  for (const wall of walls) {
    const index = (seen.get(wall.kind) ?? 0) + 1;
    seen.set(wall.kind, index);
    names.set(
      wall.id,
      (totals.get(wall.kind) ?? 0) > 1 ? `${wall.kind} ${index}` : wall.kind
    );
  }

  return names;
}

export function PaintScreen({
  photo,
  uploading,
  onPickPhoto,
  onPhotoReplaced,
  shades,
  favorites,
  pendingShade,
  onPendingUsed,
  onHome,
  notify,
}: Props) {
  // Work on this photo from before the page was reloaded, if any.
  const [resumed] = useState(() => {
    const work = loadSession<SavedWork>('paint');
    return work && work.photoId === photo?.id ? work : undefined;
  });

  const [walls, setWalls] = useState<Wall[]>(resumed?.walls ?? []);
  const [schemes, setSchemes] = useState<Scheme[]>(
    resumed?.schemes ?? [{ id: 'a', colors: {} }]
  );
  const [activeId, setActiveId] = useState(resumed?.activeId ?? 'a');
  const [history, setHistory] = useState<{ schemes: Scheme[]; activeId: string }[]>(
    resumed?.history ?? []
  );

  const [selectedId, setSelectedId] = useState<string | undefined>(resumed?.selectedId);
  const [comparing, setComparing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [detecting, setDetecting] = useState(false);

  const [tool, setTool] = useState<Tool>(resumed?.tool ?? 'tap');
  const [strokes, setStrokes] = useState<Stroke[]>(resumed?.strokes ?? []);
  const [brushOp, setBrushOp] = useState<'add' | 'remove'>(resumed?.brushOp ?? 'add');
  const [brushSize, setBrushSize] = useState(resumed?.brushSize ?? 26);
  const [undoableEdges, setUndoableEdges] = useState<Set<string>>(
    () => new Set(resumed?.undoableEdges)
  );

  /** The photo as uploaded, before any clean-up. */
  const [original, setOriginal] = useState<Photo | undefined>(resumed?.original);

  const [sheet, setSheet] = useState<'photo' | 'clean' | 'compare'>();
  const [previewId, setPreviewId] = useState('a');

  const [highlight, setHighlight] = useState<string>();
  const [outline, setOutline] = useState<string>();

  /** A new colour is being rendered in the background. */
  const [updating, setUpdating] = useState(false);

  // Numbers the walls picked by a tap. Kept with the work: reusing a
  // number would overwrite that wall's outline on the server.
  const wallCounter = useRef(resumed?.wallCounter ?? 0);

  // Latest values for async work (state captured in closures goes stale).
  const wallsRef = useRef(walls);
  wallsRef.current = walls;
  const schemesRef = useRef(schemes);
  schemesRef.current = schemes;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const photoIdRef = useRef(photo?.id);

  // Update state and its ref together, so work started in the same
  // tap already sees the new value.
  const setWallsNow = (list: Wall[]) => {
    wallsRef.current = list;
    setWalls(list);
  };

  const setSchemesNow = (update: (list: Scheme[]) => Scheme[]) => {
    const next = update(schemesRef.current);
    schemesRef.current = next;
    setSchemes(next);
  };

  const selectScheme = (id: string) => {
    activeIdRef.current = id;
    setActiveId(id);
  };

  // Set while swapping in a cleaned-up photo, so its arrival doesn't
  // start a new project.
  const replacingTo = useRef<string>(undefined);

  const active = schemes.find((scheme) => scheme.id === activeId) ?? schemes[0];
  const selected = walls.find((wall) => wall.id === selectedId);
  const names = wallNames(walls);
  const nameOf = (id: string) => names.get(id) ?? 'Wall';
  const anyColour = schemes.some((scheme) => Object.keys(scheme.colors).length);

  // ---------------------------------------------------------------
  // New photo: start a new project and find its walls automatically.
  // ---------------------------------------------------------------

  // The photo the walls and colours belong to. Starts as the photo of
  // work brought back after a reload, so that work carries on.
  const projectPhoto = useRef(resumed?.photoId);

  useEffect(() => {
    photoIdRef.current = photo?.id;

    if (photo && replacingTo.current === photo.id) {
      replacingTo.current = undefined;
      projectPhoto.current = photo.id;
      return;
    }

    const resuming = !!photo && projectPhoto.current === photo.id;
    projectPhoto.current = photo?.id;

    if (resuming) {
      // A change was still being painted when the page reloaded.
      if (resumed?.rendering) {
        void scheduleRender();
      }
    } else {
      setWalls([]);
      setSchemes([{ id: 'a', colors: {} }]);
      setActiveId('a');
      setHistory([]);
      setSelectedId(undefined);
      setComparing(false);
      setTool('tap');
      setStrokes([]);
      setUndoableEdges(new Set());
      setSheet(undefined);
      setOriginal(photo);
    }

    // Resumed work only needs its walls found if that hadn't finished.
    if (!photo || (resuming && !resumed?.detecting)) {
      return;
    }

    let cancelled = false;
    setDetecting(true);

    detectSurfaces(photo.id)
      .then(async (surfaces) => {
        const found: Wall[] = [];

        for (const surface of surfaces) {
          const wall: Wall = {
            id: surface.id,
            maskUrl: freshUrl(surface.mask_url),
            kind: kindOf(surface.type),
            splits: isBuilding(surface.type),
          };

          // Skip walls the user already selected by tapping.
          let duplicate = false;
          for (const existing of wallsRef.current) {
            if ((await maskOverlap(wall.maskUrl, existing.maskUrl)) > 0.5) {
              duplicate = true;
              break;
            }
          }

          if (!duplicate) {
            found.push(wall);
          }
        }

        if (!cancelled && found.length) {
          setWalls((list) => [...found, ...list]);
        }
      })
      .catch(() => {
        // Detection is a convenience: tapping still works.
      })
      .finally(() => {
        if (!cancelled) setDetecting(false);
      });

    return () => {
      cancelled = true;
    };
  }, [photo?.id]);

  // Keep the work, so it comes back if the page reloads while the app
  // is in the background.
  useEffect(() => {
    if (!photo) {
      return;
    }

    saveSession('paint', {
      photoId: photo.id,
      original,
      walls,
      wallCounter: wallCounter.current,
      schemes,
      activeId,
      history,
      selectedId,
      tool,
      strokes,
      brushOp,
      brushSize,
      undoableEdges: [...undoableEdges],
      detecting,
      rendering: updating,
    } satisfies SavedWork);
  }, [
    photo?.id,
    original,
    walls,
    schemes,
    activeId,
    history,
    selectedId,
    tool,
    strokes,
    brushOp,
    brushSize,
    undoableEdges,
    detecting,
    updating,
  ]);

  // ---------------------------------------------------------------
  // Overlays: the selected wall, and outlines of tappable walls.
  // ---------------------------------------------------------------

  const selectedPainted = !!(selected && active.colors[selected.id]);
  const tintSelected = tool === 'edges' || !selectedPainted;

  useEffect(() => {
    if (!selected) {
      setHighlight(undefined);
      return;
    }

    let cancelled = false;

    // Cached: re-selecting a wall is instant.
    highlightUrl(selected.maskUrl, undefined, tintSelected ? 95 : 0)
      .then((value) => {
        if (!cancelled) setHighlight(value);
      })
      .catch(() => {
        if (!cancelled) setHighlight(undefined);
      });

    return () => {
      cancelled = true;
    };
  }, [selected?.maskUrl, tintSelected]);

  const unpaintedKey = walls
    .filter((wall) => !active.colors[wall.id])
    .map((wall) => wall.maskUrl)
    .join('|');

  const showOutlines = tool === 'tap' && !selected && !comparing;

  // One combined (and cached) image for every wall that can still be
  // painted. Prepared even while hidden, so it shows instantly.
  useEffect(() => {
    if (!unpaintedKey) {
      setOutline(undefined);
      return;
    }

    let cancelled = false;

    highlightUrl(unpaintedKey.split('|'), [106, 63, 208], 45)
      .then((value) => {
        if (!cancelled) setOutline(value);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [unpaintedKey]);

  // ---------------------------------------------------------------
  // Rendering colour schemes
  // ---------------------------------------------------------------

  async function render(
    scheme: Scheme,
    photoId = photo?.id,
    wallList = wallsRef.current
  ): Promise<Scheme> {
    const surfaces = wallList
      .filter((wall) => scheme.colors[wall.id])
      .map((wall) => ({ surface_id: wall.id, color: scheme.colors[wall.id].hex }));

    if (!photoId || surfaces.length === 0) {
      return { ...scheme, painted: undefined, stale: false };
    }

    const { image_url } = await renderPaint(photoId, surfaces, scheme.id);

    return { ...scheme, painted: freshUrl(image_url), stale: false };
  }

  const replaceScheme = (scheme: Scheme) =>
    setSchemesNow((list) => list.map((item) => (item.id === scheme.id ? scheme : item)));

  // Renders of the current scheme run one at a time in the background.
  // Changes made while one runs are merged into a single next render,
  // so tapping through shades quickly never queues up stale work.
  const renderBusy = useRef(false);
  const renderAgain = useRef(false);

  async function scheduleRender() {
    if (renderBusy.current) {
      renderAgain.current = true;
      return;
    }

    renderBusy.current = true;
    setUpdating(true);

    try {
      do {
        renderAgain.current = false;

        const scheme = schemesRef.current.find(
          (item) => item.id === activeIdRef.current
        );

        if (!scheme) {
          break;
        }

        const rendered = await render(scheme, photoIdRef.current, wallsRef.current);

        // Download and decode before swapping, so the photo changes in
        // one step instead of flashing.
        if (rendered.painted) {
          await preload(rendered.painted);
        }

        if (!renderAgain.current) {
          setSchemesNow((list) =>
            list.map((item) =>
              item.id === rendered.id
                ? { ...item, painted: rendered.painted, stale: false }
                : item
            )
          );
        }
      } while (renderAgain.current);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not paint the wall.');
    } finally {
      renderBusy.current = false;
      setUpdating(false);
    }
  }

  async function waitForRender() {
    while (renderBusy.current) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function run(label: string, task: () => Promise<void>, failure: string) {
    setBusy(label);

    try {
      await task();
    } catch (error) {
      notify(error instanceof Error ? error.message : failure);
    } finally {
      setBusy(undefined);
    }
  }

  /**
   * Put a shade on a wall (or remove it) in the current scheme. The
   * choice shows immediately; the photo updates when its render is
   * ready.
   */
  function paint(wallId: string, shade: Shade | undefined) {
    const scheme = schemesRef.current.find((item) => item.id === activeIdRef.current);

    if (!scheme) {
      return;
    }

    const colors = { ...scheme.colors };

    if (shade) {
      colors[wallId] = shade;
    } else {
      delete colors[wallId];
    }

    setHistory((list) => [
      ...list,
      { schemes: schemesRef.current, activeId: activeIdRef.current },
    ]);

    setSchemesNow((list) =>
      list.map((item) => (item.id === scheme.id ? { ...item, colors } : item))
    );

    if (shade) {
      successFeedback();
    }

    void scheduleRender();
  }

  async function handleTap(point: Point) {
    if (!photo || busy) {
      return;
    }

    tapFeedback();

    // Tapping a wall that is already known selects it. On a whole
    // building, it picks out the part under the finger instead (a
    // frame, beam or panel), so parts can have their own colours.
    for (const wall of [...wallsRef.current].reverse()) {
      if (await maskContains(wall.maskUrl, point.x, point.y)) {
        if (wall.splits && (await addPart(wall, point))) {
          return;
        }

        choose(wall.id);
        return;
      }
    }

    await run(
      'Finding the wall…',
      async () => {
        wallCounter.current += 1;
        const id = `wall_${wallCounter.current}`;

        const { mask_url } = await findSurface(photo.id, point.x, point.y, id);

        const wall: Wall = { id, maskUrl: freshUrl(mask_url), kind: 'Wall' };
        const next = [...wallsRef.current, wall];

        setWallsNow(next);
        choose(id);
      },
      'Could not find a wall there.'
    );
  }

  /** Select a wall, painting it if a shade is waiting to be tried. */
  function choose(wallId: string) {
    setSelectedId(wallId);

    if (pendingShade) {
      paint(wallId, pendingShade);
      onPendingUsed();
    }
  }

  /**
   * Pick out the part of `parent` under the tap as a surface of its
   * own, painted on top of the parent. False if there is no part.
   */
  async function addPart(parent: Wall, point: Point) {
    if (!photo) {
      return false;
    }

    setBusy('Finding that part…');

    try {
      wallCounter.current += 1;
      const id = `part_${wallCounter.current}`;

      const result = await findSurface(photo.id, point.x, point.y, id, {
        parentId: parent.id,
      });

      const part: Wall = {
        id,
        maskUrl: freshUrl(result.mask_url),
        kind: `${parent.kind} part`,
        part: {
          parentId: parent.id,
          x: point.x,
          y: point.y,
          level: result.level,
          levels: result.levels,
        },
      };

      // Last in the list, so its colour goes over the parent's.
      setWallsNow([...wallsRef.current, part]);
      choose(id);
      return true;
    } catch {
      // No separate part here: the tap selects the whole surface.
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  /** Swap the selected part for a smaller or larger area at its tap. */
  async function resizePart(step: number) {
    const wall = wallsRef.current.find((item) => item.id === selectedId);

    if (!photo || !wall?.part) {
      return;
    }

    const part = wall.part;
    tapFeedback();

    await run(
      'Finding the area…',
      async () => {
        await waitForRender();

        const result = await findSurface(photo.id, part.x, part.y, wall.id, {
          parentId: part.parentId,
          level: part.level + step,
        });

        setWallsNow(
          wallsRef.current.map((item) =>
            item.id === wall.id
              ? {
                  ...item,
                  maskUrl: freshUrl(result.mask_url),
                  part: { ...part, level: result.level, levels: result.levels },
                }
              : item
          )
        );

        // Every scheme painting this part needs a new render.
        setSchemesNow((list) =>
          list.map((scheme) =>
            scheme.colors[wall.id] ? { ...scheme, stale: true } : scheme
          )
        );
        void scheduleRender();
      },
      'Could not change the area.'
    );
  }

  // Parts picked out by a tap but never painted are dropped once
  // something else is selected, so the list of walls stays short.
  useEffect(() => {
    const used = (id: string) =>
      schemesRef.current.some((scheme) => scheme.colors[id]) ||
      history.some((entry) => entry.schemes.some((scheme) => scheme.colors[id]));

    const unused = wallsRef.current.filter(
      (wall) => wall.part && wall.id !== selectedId && !used(wall.id)
    );

    if (unused.length) {
      setWallsNow(wallsRef.current.filter((wall) => !unused.includes(wall)));
    }
  }, [selectedId]);

  function undo() {
    const previous = history[history.length - 1];

    if (!previous || busy) {
      return;
    }

    tapFeedback();
    setHistory((list) => list.slice(0, -1));
    setSchemesNow(() => previous.schemes.map((scheme) => ({ ...scheme, stale: true })));
    selectScheme(previous.activeId);
    void scheduleRender();
  }

  // ---------------------------------------------------------------
  // Colour schemes A / B / C
  // ---------------------------------------------------------------

  function switchScheme(id: string) {
    tapFeedback();
    selectScheme(id);
    setSelectedId(undefined);

    const scheme = schemesRef.current.find((item) => item.id === id);

    if (scheme?.stale) {
      void scheduleRender();
    }
  }

  async function addScheme() {
    const id = SCHEME_IDS.find((name) => !schemes.some((scheme) => scheme.id === name));

    if (!id) {
      return;
    }

    tapFeedback();
    await waitForRender();

    // Start from the current colours (and their render, which is the
    // same picture), so one wall can be changed and compared.
    const current =
      schemesRef.current.find((item) => item.id === activeIdRef.current) ?? active;

    const scheme: Scheme = {
      id,
      colors: { ...current.colors },
      painted: current.painted,
      stale: current.stale,
    };

    setSchemesNow((list) => [...list, scheme].sort((a, b) => a.id.localeCompare(b.id)));
    selectScheme(id);
    setSelectedId(undefined);
    notify(`Scheme ${id.toUpperCase()} created. Change any wall to compare.`);
  }

  function deleteScheme(id: string) {
    if (schemes.length < 2) {
      return;
    }

    const rest = schemes.filter((scheme) => scheme.id !== id);
    setSchemesNow(() => rest);
    setHistory([]);

    if (activeId === id) {
      switchScheme(rest[0].id);
    }

    if (previewId === id) {
      setPreviewId(rest[0].id);
    }
  }

  async function openCompare() {
    tapFeedback();
    setSelectedId(undefined);

    await run(
      'Preparing comparison…',
      async () => {
        await waitForRender();

        const updated = await Promise.all(
          schemesRef.current.map((scheme) => (scheme.stale ? render(scheme) : scheme))
        );
        setSchemesNow(() => updated);
        setPreviewId(activeIdRef.current);
        setSheet('compare');
      },
      'Could not prepare the comparison.'
    );
  }

  // ---------------------------------------------------------------
  // Fix edges (brush on the selected wall)
  // ---------------------------------------------------------------

  function startEdges() {
    if (!selected) {
      return;
    }

    setTool('edges');
    setBrushOp('add');
    setStrokes([]);
    setComparing(false);
  }

  async function applyEdges(action: 'add' | 'remove' | 'undo') {
    if (!photo || !selected) {
      return;
    }

    const wallId = selected.id;

    await run(
      action === 'undo' ? 'Undoing…' : 'Updating edges…',
      async () => {
        await waitForRender();

        const result = await editSurface(
          photo.id,
          wallId,
          action,
          action === 'undo' ? [] : strokes
        );

        const maskUrl = maskUrlFor(photo.id, wallId);
        const nextWalls = wallsRef.current.map((wall) =>
          wall.id === wallId ? { ...wall, maskUrl } : wall
        );

        setWallsNow(nextWalls);
        setStrokes([]);
        setUndoableEdges((set) => {
          const next = new Set(set);
          if (result.can_undo) next.add(wallId);
          else next.delete(wallId);
          return next;
        });

        // Every scheme painting this wall needs a new render.
        setSchemesNow((list) =>
          list.map((scheme) =>
            scheme.colors[wallId] ? { ...scheme, stale: true } : scheme
          )
        );
        void scheduleRender();
        successFeedback();
      },
      'Could not update the edges.'
    );
  }

  // ---------------------------------------------------------------
  // Clean up (wires, poles, clutter)
  // ---------------------------------------------------------------

  /** Swap in another version of the photo, keeping walls and colours. */
  async function swapPhoto(next: Photo) {
    await waitForRender();

    replacingTo.current = next.id;
    photoIdRef.current = next.id;
    onPhotoReplaced(next);

    setWallsNow(
      wallsRef.current.map((wall) => ({
        ...wall,
        maskUrl: maskUrlFor(next.id, wall.id),
      }))
    );

    setSchemesNow((list) => list.map((scheme) => ({ ...scheme, stale: true })));
    await scheduleRender();
  }

  async function autoClean() {
    if (!photo) {
      return;
    }

    setSheet(undefined);

    await run(
      'Removing wires and clutter…',
      async () => {
        const { photo: cleaned, removed } = await cleanUpPhoto(photo.id, true);
        await swapPhoto(cleaned);
        successFeedback();
        notify(
          removed.length
            ? `Removed: ${removed.join(', ')}. Use Erase for anything left.`
            : 'Nothing to remove automatically. Use Erase to brush over things.'
        );
      },
      'Clean-up failed.'
    );
  }

  async function eraseMarked() {
    if (!photo || strokes.length === 0) {
      return;
    }

    await run(
      'Erasing…',
      async () => {
        const { photo: cleaned } = await cleanUpPhoto(photo.id, false, strokes);
        setStrokes([]);
        await swapPhoto(cleaned);
        successFeedback();
      },
      'Could not erase.'
    );
  }

  async function restoreOriginal() {
    if (!photo || !original || original.id === photo.id) {
      return;
    }

    setSheet(undefined);

    await run(
      'Restoring…',
      async () => {
        await transferSurfaces(photo.id, original.id);
        await swapPhoto(original);
        notify('Back to your original photo.');
      },
      'Could not restore the original photo.'
    );
  }

  async function share() {
    if (!active.painted) {
      return;
    }

    try {
      const result = await shareOrSave(
        active.painted,
        `griplac-${active.id}-${new Date().toISOString().slice(0, 10)}.png`,
        'My walls in Griplac colours'
      );

      if (result === 'saved') {
        notify('Image saved.');
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not save the image.');
    }
  }

  // ---------------------------------------------------------------
  // Screens
  // ---------------------------------------------------------------

  if (!photo) {
    return (
      <div className="screen-content">
        <Header onHome={onHome} />

        {pendingShade && <PendingBanner shade={pendingShade} onClear={onPendingUsed} />}

        <PhotoEmptyState
          icon={<RollerIcon size={34} />}
          title="See your walls in a new colour"
          text="Take a photo of a room or the outside of your home. We find the walls for you, then you try our shades in seconds."
          steps={[
            'Take or choose a photo',
            'Tap a wall we found (or any wall)',
            'Pick a shade, make a second scheme and compare',
          ]}
          onPick={onPickPhoto}
          disabled={uploading}
        />
      </div>
    );
  }

  const cleaned = !!original && original.id !== photo.id;
  const brushing = tool === 'edges' || tool === 'erase';
  const sheetOpen = (!!selected && !comparing) || brushing;
  const paintedWalls = walls.filter((wall) => active.colors[wall.id]);

  // Colours already in this scheme, to give more parts the same one.
  const usedShades = Array.from(
    new Map(
      Object.values(active.colors)
        .filter((shade) => !isUnpainted(shade))
        .map((shade) => [shade.code, shade])
    ).values()
  );

  const building = walls.find((wall) => wall.splits);

  return (
    <div className={sheetOpen ? 'screen-content with-sheet' : 'screen-content'}>
      <Header onHome={onHome}>
        <button
          type="button"
          className="icon-btn"
          aria-label="Undo"
          onClick={undo}
          disabled={!history.length || !!busy || brushing}
        >
          <UndoIcon />
        </button>

        <button
          type="button"
          className={comparing ? 'icon-btn active' : 'icon-btn'}
          aria-label="Compare before and after"
          aria-pressed={comparing}
          onClick={() => {
            setComparing((value) => !value);
            setSelectedId(undefined);
          }}
          disabled={!active.painted || !!busy || brushing}
        >
          <CompareIcon />
        </button>

        <button
          type="button"
          className="icon-btn"
          aria-label="Clean up photo"
          onClick={() => setSheet('clean')}
          disabled={!!busy || brushing}
        >
          <SparkleIcon />
        </button>

        <button
          type="button"
          className="icon-btn"
          aria-label="Share or save"
          onClick={share}
          disabled={!active.painted || !!busy}
        >
          <ShareIcon />
        </button>

        <button
          type="button"
          className="icon-btn"
          aria-label="New photo"
          onClick={() => setSheet('photo')}
          disabled={!!busy || uploading || brushing}
        >
          <CameraIcon />
        </button>
      </Header>

      {pendingShade && <PendingBanner shade={pendingShade} onClear={onPendingUsed} />}

      {anyColour && !brushing && (
        <div className="scheme-bar" role="tablist" aria-label="Colour schemes">
          <span className="scheme-label">Schemes</span>
          {schemes.map((scheme) => (
            <button
              key={scheme.id}
              type="button"
              role="tab"
              aria-label={`Scheme ${scheme.id.toUpperCase()}`}
              aria-selected={scheme.id === activeId}
              className={scheme.id === activeId ? 'scheme-chip active' : 'scheme-chip'}
              onClick={() => switchScheme(scheme.id)}
              disabled={!!busy}
            >
              <span className="scheme-dots">
                {Object.values(scheme.colors)
                  .slice(0, 3)
                  .map((shade, index) => (
                    <i key={index} style={{ background: dotBackground(shade) }} />
                  ))}
              </span>
              {scheme.id.toUpperCase()}
            </button>
          ))}

          {schemes.length < MAX_SCHEMES && (
            <button
              type="button"
              className="scheme-chip add"
              onClick={addScheme}
              disabled={!!busy}
            >
              <PlusIcon size={16} />
              New
            </button>
          )}

          {schemes.length > 1 && (
            <button
              type="button"
              className="scheme-chip compare"
              onClick={openCompare}
              disabled={!!busy}
            >
              <CompareIcon size={16} />
              Compare
            </button>
          )}
        </div>
      )}

      <PhotoStage
        src={active.painted ?? photo.url}
        alt="Your photo"
        zoomKey={photo.id}
        onTap={comparing || brushing ? undefined : handleTap}
        compareSrc={comparing ? original?.url ?? photo.url : undefined}
        busyLabel={busy}
        working={updating ? 'Painting…' : undefined}
        brush={
          brushing
            ? {
                strokes,
                onChange: setStrokes,
                size: brushSize,
                color: tool === 'erase' || brushOp === 'remove' ? BRUSH_REMOVE : BRUSH_ADD,
              }
            : undefined
        }
      >
        {showOutlines && outline && <img className="overlay" src={outline} alt="" />}

        {highlight && tool !== 'erase' && <img className="overlay" src={highlight} alt="" />}
      </PhotoStage>

      {!sheetOpen &&
        (comparing ? (
          <p className="hint">
            <CompareIcon size={18} />
            Drag the slider to compare. Tap the compare button again to keep painting.
          </p>
        ) : detecting && walls.length === 0 ? (
          <p className="hint">
            <span className="spinner dark" />
            Finding the walls in your photo…
          </p>
        ) : walls.length === 0 ? (
          <p className="hint">
            <TapIcon size={18} />
            Tap a wall in the photo to paint it.
          </p>
        ) : (
          <div className="wall-list">
            {walls.map((wall) => (
              <button
                key={wall.id}
                type="button"
                className="wall-chip"
                onClick={() => setSelectedId(wall.id)}
              >
                <span
                  className="dot"
                  style={{ background: dotBackground(active.colors[wall.id]) }}
                />
                {nameOf(wall.id)}
                <small>{active.colors[wall.id]?.name ?? 'No colour'}</small>
              </button>
            ))}

            <span className="wall-list-hint">
              {building
                ? `Tap the building to paint one part, like a frame or beam. Tap ${nameOf(building.id)} here to paint all of it.`
                : paintedWalls.length
                  ? 'Tap any wall to change it'
                  : 'Tap a wall in the photo or here to paint it'}
            </span>
          </div>
        ))}

      {/* Colour sheet for the selected wall */}
      {selected && !comparing && tool === 'tap' && (
        <Sheet
          inline
          title={
            <>
              {nameOf(selected.id)}
              <small>
                {!active.colors[selected.id]
                  ? 'Choose a colour'
                  : isUnpainted(active.colors[selected.id])
                    ? 'Left as in the photo'
                    : `${active.colors[selected.id].name} ${active.colors[selected.id].code} · ${active.colors[selected.id].range}`}
                {schemes.length > 1 && ` · Scheme ${activeId.toUpperCase()}`}
              </small>
            </>
          }
          onClose={() => setSelectedId(undefined)}
        >
          <div className="sheet-tools">
            {selected.part && (
              <>
                <button
                  type="button"
                  className="tool-btn"
                  onClick={() => resizePart(-1)}
                  disabled={!!busy || selected.part.level === 0}
                >
                  <MinusIcon size={18} />
                  Smaller
                </button>

                {selected.part.level < selected.part.levels - 1 ? (
                  <button
                    type="button"
                    className="tool-btn"
                    onClick={() => resizePart(1)}
                    disabled={!!busy}
                  >
                    <PlusIcon size={18} />
                    Larger
                  </button>
                ) : (
                  <button
                    type="button"
                    className="tool-btn"
                    onClick={() => setSelectedId(selected.part?.parentId)}
                    disabled={!!busy}
                  >
                    <PlusIcon size={18} />
                    All of {nameOf(selected.part.parentId)}
                  </button>
                )}
              </>
            )}

            {selected.part && !isUnpainted(active.colors[selected.id]) && (
              <button
                type="button"
                className="tool-btn"
                onClick={() => paint(selected.id, UNPAINTED)}
                disabled={!!busy}
              >
                <EraserIcon size={18} />
                Leave unpainted
              </button>
            )}

            <button type="button" className="tool-btn" onClick={startEdges} disabled={!!busy}>
              <BrushIcon size={18} />
              Fix edges
            </button>

            {active.colors[selected.id] && (
              <button
                type="button"
                className="tool-btn danger"
                onClick={() => paint(selected.id, undefined)}
                disabled={!!busy}
              >
                <TrashIcon size={18} />
                Remove colour
              </button>
            )}
          </div>

          <ShadePicker
            shades={shades}
            favorites={favorites}
            selectedCode={active.colors[selected.id]?.code}
            onPick={(shade) => paint(selected.id, shade)}
            recent={usedShades}
            columns={5}
          />
        </Sheet>
      )}

      {/* Brush tools: fix a wall's edges, or erase objects */}
      {brushing && (
        <Sheet
          inline
          title={
            tool === 'edges' ? (
              <>
                Fix edges
                <small>{selected ? nameOf(selected.id) : ''}</small>
              </>
            ) : (
              <>
                Erase objects
                <small>Brush over anything you want removed</small>
              </>
            )
          }
          onClose={() => {
            setTool('tap');
            setStrokes([]);
          }}
        >
          {tool === 'edges' && (
            <div className="segmented" role="radiogroup" aria-label="Brush">
              <button
                type="button"
                role="radio"
                aria-checked={brushOp === 'add'}
                className={brushOp === 'add' ? 'active' : ''}
                onClick={() => setBrushOp('add')}
              >
                <PlusIcon size={16} />
                Add to wall
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={brushOp === 'remove'}
                className={brushOp === 'remove' ? 'active' : ''}
                onClick={() => setBrushOp('remove')}
              >
                <EraserIcon size={16} />
                Remove from wall
              </button>
            </div>
          )}

          <label className="brush-size">
            <span>Brush size</span>
            <input
              type="range"
              min={10}
              max={70}
              value={brushSize}
              onChange={(event) => setBrushSize(Number(event.target.value))}
            />
            <i style={{ width: brushSize / 2, height: brushSize / 2 }} />
          </label>

          <p className="muted small">
            {tool === 'edges'
              ? brushOp === 'add'
                ? 'Paint over parts of the wall that were missed.'
                : 'Paint over things that should not be painted, like pipes or trim.'
              : 'Paint over wires, poles, signs or anything else, then press Erase.'}{' '}
            Pinch or use + to zoom in for detail, and move around with two fingers.
          </p>

          <div className="tool-actions">
            {tool === 'edges' ? (
              <>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => applyEdges(brushOp)}
                  disabled={!!busy || strokes.length === 0}
                >
                  Apply
                </button>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => applyEdges('undo')}
                  disabled={!!busy || !selected || !undoableEdges.has(selected.id)}
                >
                  Undo edit
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn primary"
                  onClick={eraseMarked}
                  disabled={!!busy || strokes.length === 0}
                >
                  Erase
                </button>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => setStrokes((list) => list.slice(0, -1))}
                  disabled={!!busy || strokes.length === 0}
                >
                  Undo stroke
                </button>
              </>
            )}

            <button
              type="button"
              className="btn secondary"
              onClick={() => {
                setTool('tap');
                setStrokes([]);
              }}
              disabled={!!busy}
            >
              Done
            </button>
          </div>
        </Sheet>
      )}

      {sheet === 'clean' && (
        <Sheet title="Clean up photo" onClose={() => setSheet(undefined)}>
          <p className="muted">
            Remove things that get in the way of seeing your walls. Your
            colours are kept.
          </p>

          <button type="button" className="option-card" onClick={autoClean}>
            <span className="option-icon">
              <SparkleIcon />
            </span>
            <span>
              <strong>Automatic clean-up</strong>
              <small>Removes overhead wires, poles, vehicles, people and clutter</small>
            </span>
          </button>

          <button
            type="button"
            className="option-card"
            onClick={() => {
              setSheet(undefined);
              setSelectedId(undefined);
              setComparing(false);
              setStrokes([]);
              setTool('erase');
            }}
          >
            <span className="option-icon">
              <EraserIcon />
            </span>
            <span>
              <strong>Brush to erase</strong>
              <small>Paint over anything else you want gone</small>
            </span>
          </button>

          {cleaned && (
            <button type="button" className="btn ghost full" onClick={restoreOriginal}>
              Go back to the original photo
            </button>
          )}
        </Sheet>
      )}

      {sheet === 'compare' && (
        <Sheet title="Compare schemes" onClose={() => setSheet(undefined)}>
          <CompareSchemes
            schemes={schemes}
            walls={walls}
            previewId={previewId}
            photoUrl={photo.url}
            nameOf={nameOf}
            onPreview={(id) => {
              tapFeedback();
              setPreviewId(id);
            }}
            onUse={(id) => {
              setActiveId(id);
              setSheet(undefined);
              notify(`Using scheme ${id.toUpperCase()}.`);
            }}
            onDelete={deleteScheme}
          />
        </Sheet>
      )}

      {sheet === 'photo' && (
        <Sheet title="New photo" onClose={() => setSheet(undefined)}>
          <p className="muted">
            Starting with a new photo clears the colours on this one. Share
            or save it first if you want to keep it.
          </p>
          <PhotoButtons
            onPick={(file) => {
              setSheet(undefined);
              onPickPhoto(file);
            }}
            disabled={uploading}
          />
        </Sheet>
      )}
    </div>
  );
}

/** Schemes side by side, with a large preview of the chosen one. */
function CompareSchemes({
  schemes,
  walls,
  previewId,
  photoUrl,
  nameOf,
  onPreview,
  onUse,
  onDelete,
}: {
  schemes: Scheme[];
  walls: Wall[];
  previewId: string;
  photoUrl: string;
  nameOf: (id: string) => string;
  onPreview: (id: string) => void;
  onUse: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const preview = schemes.find((scheme) => scheme.id === previewId) ?? schemes[0];

  return (
    <div className="compare-view">
      <div className="compare-preview">
        <img src={preview.painted ?? photoUrl} alt={`Scheme ${preview.id.toUpperCase()}`} />
        <span className="tag tag-left">Scheme {preview.id.toUpperCase()}</span>
      </div>

      <div
        className="scheme-grid"
        style={{ gridTemplateColumns: `repeat(${schemes.length}, minmax(0, 1fr))` }}
      >
        {schemes.map((scheme) => (
          <article
            key={scheme.id}
            className={scheme.id === preview.id ? 'scheme-card active' : 'scheme-card'}
          >
            <button
              type="button"
              className="scheme-thumb"
              onClick={() => onPreview(scheme.id)}
              aria-label={`Show scheme ${scheme.id.toUpperCase()}`}
            >
              <img src={scheme.painted ?? photoUrl} alt="" />
            </button>

            <strong>Scheme {scheme.id.toUpperCase()}</strong>

            <ul>
              {walls
                .filter((wall) => scheme.colors[wall.id])
                .map((wall) => (
                  <li key={wall.id}>
                    <i style={{ background: dotBackground(scheme.colors[wall.id]) }} />
                    <span>
                      {nameOf(wall.id)}: {scheme.colors[wall.id].name}
                    </span>
                  </li>
                ))}
            </ul>
          </article>
        ))}
      </div>

      <div className="tool-actions">
        <button type="button" className="btn primary" onClick={() => onUse(preview.id)}>
          Use scheme {preview.id.toUpperCase()}
        </button>

        {schemes.length > 1 && (
          <button type="button" className="btn secondary" onClick={() => onDelete(preview.id)}>
            <TrashIcon size={18} />
            Delete
          </button>
        )}
      </div>
    </div>
  );
}

function Header({ onHome, children }: { onHome: () => void; children?: ReactNode }) {
  return (
    <ScreenHeader title="Paint" subtitle="Tap a wall" onHome={onHome}>
      {children}
    </ScreenHeader>
  );
}

function PendingBanner({ shade, onClear }: { shade: Shade; onClear: () => void }) {
  return (
    <div className="banner">
      <span className="dot big" style={{ background: shade.hex }} />
      <div>
        <strong>Trying {shade.name}</strong>
        <small>Tap a wall to paint it in this shade.</small>
      </div>
      <button type="button" className="icon-btn" aria-label="Cancel" onClick={onClear}>
        <CloseIcon size={18} />
      </button>
    </div>
  );
}
