import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { INITIAL_DATA, TEXTBOX_DEFAULTS } from 'src/config';
import { colors } from 'src/fixtures/colors';
import { useHistory } from 'src/hooks/useHistory';
import { useScene } from 'src/hooks/useScene';
import { useView } from 'src/hooks/useView';
import { ModelProvider, useModelStoreApi } from 'src/stores/modelStore';
import { SceneProvider, useSceneStoreApi } from 'src/stores/sceneStore';
import { UiStateProvider, useUiStateStoreApi } from 'src/stores/uiStateStore';
import type { Coords, View } from 'src/types';
import { getTilePosition } from 'src/utils';
import { useInteractionManager } from '../useInteractionManager';

const MIDDLE_BUTTON = 1;
const MIDDLE_HELD = 4;
const FRAME_MS = 16;

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const Wrapper = ({ children }: { children: React.ReactNode }) => {
  return (
    <ModelProvider>
      <SceneProvider>
        <UiStateProvider>{children}</UiStateProvider>
      </SceneProvider>
    </ModelProvider>
  );
};

const setup = () => {
  const { result } = renderHook(
    () => {
      return { manager: useInteractionManager(), uiState: useUiStateStoreApi() };
    },
    { wrapper: Wrapper }
  );

  act(() => {
    result.current.manager.setInteractionsElement(document.createElement('div'));
    result.current.uiState.getState().actions.setEditorMode('EDITABLE');
  });

  return result.current.uiState;
};

const fire = (type: string, x: number, y: number, buttons: number) => {
  act(() => {
    window.dispatchEvent(
      new MouseEvent(type, { clientX: x, clientY: y, button: MIDDLE_BUTTON, buttons })
    );
    jest.advanceTimersByTime(FRAME_MS);
  });
};

beforeAll(() => {
  global.ResizeObserver = NoopResizeObserver as unknown as typeof ResizeObserver;
  // jsdom has no canvas, and text boxes measure their text with one.
  HTMLCanvasElement.prototype.getContext = (() => {
    return { measureText: () => ({ width: 40 }) };
  }) as unknown as HTMLCanvasElement['getContext'];
});

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useInteractionManager panning', () => {
  test('a middle-button drag moves the canvas exactly as far as the mouse', () => {
    const uiState = setup();

    fire('mousemove', 100, 100, 0);
    fire('mousedown', 100, 100, MIDDLE_HELD);
    for (let step = 1; step <= 10; step++) {
      fire('mousemove', 100 + step * 10, 100 + step * 5, MIDDLE_HELD);
    }
    fire('mouseup', 200, 150, 0);

    expect(uiState.getState().scroll.position).toEqual({ x: 100, y: 50 });
    expect(uiState.getState().mode.type).toBe('CURSOR');
  });

  test('a pan released outside the page ends on the next buttonless move', () => {
    const uiState = setup();

    fire('mousedown', 100, 100, MIDDLE_HELD);
    fire('mousemove', 60, 100, MIDDLE_HELD);
    // The mouseup happened outside the page and never arrives.
    fire('mousemove', 80, 100, 0);
    fire('mousemove', 140, 100, 0);

    expect(uiState.getState().scroll.position).toEqual({ x: -40, y: 0 });
    expect(uiState.getState().mode.type).toBe('CURSOR');
  });
});

describe('useInteractionManager undo steps', () => {
  const setupEditor = (view: Partial<View> = {}) => {
    const canvas = document.body.appendChild(document.createElement('div'));
    const { result } = renderHook(
      () => {
        return {
          manager: useInteractionManager(),
          uiState: useUiStateStoreApi(),
          model: useModelStoreApi(),
          scene: useSceneStoreApi(),
          history: useHistory(),
          view: useView(),
          // Like the toolbar, which doesn't share the manager's scene.
          toolbarScene: useScene()
        };
      },
      { wrapper: Wrapper }
    );
    const { manager, uiState, model, scene } = result.current;
    const { actions } = uiState.getState();

    act(() => {
      const initialModel = {
        ...INITIAL_DATA,
        colors,
        items: (view.items ?? []).map(({ id }) => ({ id, name: id })),
        views: [{ id: 'view1', name: 'View', items: [], ...view }]
      };
      manager.setInteractionsElement(canvas);
      model.getState().actions.set(initialModel, true);
      result.current.view.changeView('view1', initialModel);
      actions.setEditorMode('EDITABLE');
    });

    const mouse = (
      type: string,
      tile: Coords,
      buttons: number,
      target: EventTarget = canvas
    ) => {
      const { x, y } = getTilePosition({ tile });
      act(() => {
        target.dispatchEvent(
          new MouseEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true })
        );
      });
    };
    const nextFrame = () => {
      act(() => {
        jest.advanceTimersByTime(FRAME_MS);
      });
    };

    return {
      actions,
      toolbarScene: result.current.toolbarScene,
      diagram: () => {
        const { connectors, textBoxes } = scene.getState();
        return { view: model.getState().views[0], scene: { connectors, textBoxes } };
      },
      history: () => {
        const { canUndo, canRedo } = result.current.history;
        return { canUndo, canRedo };
      },
      undo: () => {
        act(() => {
          result.current.history.undo();
        });
      },
      redo: () => {
        act(() => {
          result.current.history.redo();
        });
      },
      key: (key: string, ctrlKey = false) => {
        act(() => {
          document.body.dispatchEvent(
            new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true })
          );
        });
      },
      mouse,
      nextFrame,
      moveTo: (tile: Coords, buttons: number) => {
        mouse('mousemove', tile, buttons);
        nextFrame();
      },
      press: (tile: Coords) => {
        mouse('mousemove', tile, 0);
        nextFrame();
        mouse('mousedown', tile, 1);
      }
    };
  };

  type Editor = ReturnType<typeof setupEditor>;

  interface Gesture {
    name: string;
    view?: Partial<View>;
    start: Coords;
    // Everything up to the point where the item follows the pointer.
    begin: (editor: Editor) => void;
    // How the pointer moves on from the start, with the button held or not.
    path: Coords[];
    isHeld: boolean;
  }

  const color = colors[0].id;
  const ORIGIN = { x: 0, y: 0 };
  const node = { id: 'node', tile: ORIGIN };
  const rectangle = { id: 'rectangle', color, from: ORIGIN, to: { x: 2, y: 2 } };
  const textBox = { ...TEXTBOX_DEFAULTS, id: 'text', tile: ORIGIN };
  const connector = {
    id: 'connector',
    color,
    anchors: [
      { id: 'start', ref: { tile: ORIGIN } },
      { id: 'end', ref: { tile: { x: 6, y: 0 } } }
    ]
  };
  const RIGHTWARDS = [1, 2, 3, 4, 5].map((x) => ({ x, y: 0 }));

  const existingItemGestures: Gesture[] = [
    {
      name: 'a dragged node',
      view: { items: [node] },
      start: ORIGIN,
      begin: (editor) => editor.press(ORIGIN),
      path: RIGHTWARDS,
      isHeld: true
    },
    {
      name: 'a dragged text box',
      view: { textBoxes: [textBox] },
      start: ORIGIN,
      begin: (editor) => editor.press(ORIGIN),
      path: RIGHTWARDS,
      isHeld: true
    },
    {
      name: 'a dragged rectangle',
      view: { rectangles: [rectangle] },
      start: ORIGIN,
      begin: (editor) => editor.press(ORIGIN),
      path: RIGHTWARDS,
      isHeld: true
    },
    {
      name: 'a dragged selection',
      view: {
        items: [node],
        textBoxes: [{ ...textBox, tile: { x: 0, y: 4 } }],
        rectangles: [rectangle]
      },
      start: ORIGIN,
      begin: (editor) => {
        act(() => {
          editor.actions.setMode({
            type: 'LASSO',
            showCursor: true,
            isDragging: false,
            selection: {
              startTile: ORIGIN,
              endTile: { x: 4, y: 4 },
              items: [
                { type: 'ITEM', id: 'node' },
                { type: 'TEXTBOX', id: 'text' },
                { type: 'RECTANGLE', id: 'rectangle' }
              ]
            }
          });
        });
        editor.press(ORIGIN);
      },
      path: RIGHTWARDS,
      isHeld: true
    },
    {
      name: 'a resized rectangle',
      view: { rectangles: [rectangle] },
      start: rectangle.to,
      begin: (editor) => {
        editor.moveTo(rectangle.to, 0);
        // What RectangleTransformControls does when a corner is pressed.
        act(() => {
          editor.actions.setMode({
            type: 'RECTANGLE.TRANSFORM',
            id: rectangle.id,
            selectedAnchor: 'TOP_RIGHT',
            showCursor: true
          });
        });
        editor.mouse('mousedown', rectangle.to, 1);
      },
      path: [3, 4, 5, 6, 7].map((x) => ({ x, y: x })),
      isHeld: true
    },
    {
      name: 'a dragged connector anchor',
      view: { connectors: [connector] },
      start: { x: 6, y: 0 },
      begin: (editor) => editor.press({ x: 6, y: 0 }),
      path: [1, 2, 3, 4, 5].map((y) => ({ x: 6, y })),
      isHeld: true
    },
    {
      name: 'a waypoint added to a connector and dragged',
      view: { connectors: [connector] },
      start: { x: 3, y: 0 },
      begin: (editor) => editor.press({ x: 3, y: 0 }),
      path: [1, 2, 3, 4, 5].map((y) => ({ x: 3, y })),
      isHeld: true
    }
  ];

  const clickModeConnector: Gesture = {
    name: 'a connector drawn in click mode',
    start: ORIGIN,
    begin: (editor) => {
      act(() => {
        editor.actions.setConnectorInteractionMode('click');
        editor.actions.setMode({ type: 'CONNECTOR', id: null, showCursor: true });
      });
      editor.press(ORIGIN);
      editor.mouse('mouseup', ORIGIN, 0);
    },
    path: RIGHTWARDS,
    isHeld: false
  };

  const toolbarTextBox: Gesture = {
    name: 'a text box placed from the toolbar',
    start: ORIGIN,
    begin: (editor) => {
      act(() => {
        editor.toolbarScene.createTextBox(textBox);
        editor.actions.setMode({
          type: 'TEXTBOX',
          showCursor: false,
          id: textBox.id
        });
      });
    },
    path: RIGHTWARDS,
    isHeld: false
  };

  const newItemGestures: Gesture[] = [
    {
      name: 'a drawn rectangle',
      start: ORIGIN,
      begin: (editor) => {
        act(() => {
          editor.actions.setMode({
            type: 'RECTANGLE.DRAW',
            showCursor: true,
            id: null
          });
        });
        editor.press(ORIGIN);
      },
      path: RIGHTWARDS,
      isHeld: true
    },
    clickModeConnector,
    {
      name: 'a connector drawn in drag mode',
      start: ORIGIN,
      begin: (editor) => {
        act(() => {
          editor.actions.setConnectorInteractionMode('drag');
          editor.actions.setMode({ type: 'CONNECTOR', id: null, showCursor: true });
        });
        editor.press(ORIGIN);
      },
      path: RIGHTWARDS,
      isHeld: true
    },
    toolbarTextBox,
    {
      name: 'a text box placed with its hotkey',
      start: ORIGIN,
      begin: (editor) => editor.key('t'),
      path: RIGHTWARDS,
      isHeld: false
    }
  ];

  const gestures = [...existingItemGestures, ...newItemGestures];

  const finish = (editor: Editor, tile: Coords, isHeld: boolean) => {
    if (!isHeld) editor.mouse('mousedown', tile, 1);
    editor.mouse('mouseup', tile, 0);
  };

  const pasteRectangle = async (editor: Editor) => {
    const text = JSON.stringify([
      {
        type: 'RECTANGLE',
        item: { ...rectangle, from: { x: 9, y: 9 }, to: { x: 9, y: 9 } }
      }
    ]);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: () => Promise.resolve(text) }
    });
    await act(async () => {
      editor.key('v', true);
    });
  };

  test.each(gestures)('$name is one undo step', ({ view, begin, path, isHeld }) => {
    const editor = setupEditor(view);
    const before = editor.diagram();

    begin(editor);
    const previews = path.map((tile) => {
      editor.moveTo(tile, isHeld ? 1 : 0);
      return JSON.stringify({ ...editor.diagram().view, lastUpdated: null });
    });
    // Every tile on the way gave another preview, so these really were many changes.
    expect(new Set(previews).size).toBe(path.length);
    finish(editor, path[path.length - 1], isHeld);

    const after = editor.diagram();
    expect(after).not.toEqual(before);

    editor.undo();
    expect(editor.diagram()).toEqual(before);
    expect(editor.history()).toEqual({ canUndo: false, canRedo: true });

    editor.redo();
    expect(editor.diagram()).toEqual(after);
    expect(editor.history()).toEqual({ canUndo: true, canRedo: false });
  });

  test.each(existingItemGestures)(
    '$name adds no undo step if it stays on its tile',
    ({ view, start, begin }) => {
      const editor = setupEditor(view);
      const before = editor.diagram();

      begin(editor);
      editor.moveTo(start, 1);
      editor.mouse('mouseup', start, 0);

      expect(editor.diagram()).toEqual(before);
      expect(editor.history()).toEqual({ canUndo: false, canRedo: false });
    }
  );

  test.each(gestures)(
    'undo in the middle of it takes $name back for good',
    ({ view, begin, path, isHeld }) => {
      const editor = setupEditor(view);
      const before = editor.diagram();
      const buttons = isHeld ? 1 : 0;

      begin(editor);
      editor.moveTo(path[0], buttons);
      editor.moveTo(path[1], buttons);
      // This move is still waiting for its frame when undo is pressed.
      editor.mouse('mousemove', path[2], buttons);
      editor.key('z', true);
      editor.nextFrame();
      expect(editor.diagram()).toEqual(before);

      editor.moveTo(path[3], buttons);
      finish(editor, path[4], isHeld);
      expect(editor.diagram()).toEqual(before);
      expect(editor.history()).toEqual({ canUndo: false, canRedo: true });
    }
  );

  const drag = (editor: Editor) => {
    editor.press(ORIGIN);
    RIGHTWARDS.forEach((tile) => editor.moveTo(tile, 1));
    editor.mouse('mouseup', RIGHTWARDS[RIGHTWARDS.length - 1], 0);
  };

  test('a drag undone and released outside the page leaves the next drag working', () => {
    const editor = setupEditor({ items: [node] });

    editor.press(ORIGIN);
    editor.moveTo({ x: 1, y: 0 }, 1);
    editor.moveTo({ x: 2, y: 0 }, 1);
    editor.key('z', true);
    // The mouseup happened outside the page and never arrives.
    editor.moveTo({ x: 7, y: 7 }, 0);

    drag(editor);
    expect(editor.diagram().view.items[0].tile).toEqual({ x: 5, y: 0 });
  });

  test('redo while an item is pressed ends the press', () => {
    const editor = setupEditor({ items: [node] });
    const before = editor.diagram();

    drag(editor);
    const after = editor.diagram();
    expect(after).not.toEqual(before);
    editor.undo();

    editor.press(ORIGIN);
    editor.key('y', true);
    RIGHTWARDS.forEach((tile) => editor.moveTo(tile, 1));
    editor.mouse('mouseup', { x: 5, y: 0 }, 0);
    expect(editor.diagram()).toEqual(after);

    editor.undo();
    expect(editor.diagram()).toEqual(before);
    expect(editor.history()).toEqual({ canUndo: false, canRedo: true });
  });

  test('every placed icon is its own undo step', () => {
    const editor = setupEditor();
    const before = editor.diagram();
    const place = (tile: Coords) => {
      act(() => {
        editor.actions.setMode({
          type: 'PLACE_ICON',
          showCursor: true,
          id: 'icon'
        });
      });
      editor.press(tile);
      editor.mouse('mouseup', tile, 0);
    };

    place(ORIGIN);
    const withOne = editor.diagram();
    expect(withOne.view.items).toHaveLength(1);
    place({ x: 3, y: 0 });
    expect(editor.diagram().view.items).toHaveLength(2);

    editor.undo();
    expect(editor.diagram()).toEqual(withOne);
    editor.undo();
    expect(editor.diagram()).toEqual(before);
    expect(editor.history().canUndo).toBe(false);
  });

  test('a paste undone while drawing a connector leaves one step and nothing to redo', async () => {
    const editor = setupEditor();
    const before = editor.diagram();

    clickModeConnector.begin(editor);
    editor.moveTo({ x: 1, y: 0 }, 0);
    await pasteRectangle(editor);
    expect(editor.diagram().view.rectangles).toHaveLength(1);
    editor.key('z', true);
    expect(editor.diagram().view.rectangles ?? []).toHaveLength(0);

    editor.moveTo({ x: 2, y: 0 }, 0);
    finish(editor, { x: 2, y: 0 }, false);
    const after = editor.diagram();
    expect(after.view.connectors).toHaveLength(1);
    expect(editor.history()).toEqual({ canUndo: true, canRedo: false });

    editor.undo();
    expect(editor.diagram()).toEqual(before);
    editor.redo();
    expect(editor.diagram()).toEqual(after);
  });

  test('a paste in the middle of a drag keeps its own undo step', async () => {
    const editor = setupEditor({ items: [node] });
    const before = editor.diagram();

    editor.press(ORIGIN);
    editor.moveTo({ x: 1, y: 0 }, 1);
    editor.moveTo({ x: 2, y: 0 }, 1);
    const dragged = editor.diagram();
    await pasteRectangle(editor);
    editor.moveTo({ x: 3, y: 0 }, 1);
    editor.mouse('mouseup', { x: 3, y: 0 }, 0);

    editor.undo();
    expect(editor.diagram()).toEqual(dragged);
    editor.undo();
    expect(editor.diagram()).toEqual(before);
    expect(editor.history().canUndo).toBe(false);
  });

  test.each([
    {
      name: 'a text box dropped outside the canvas',
      gesture: toolbarTextBox,
      cancel: (editor: Editor) => {
        editor.mouse('mouseup', { x: 1, y: 0 }, 0, window);
      }
    },
    {
      name: 'a connector given up with Escape',
      gesture: clickModeConnector,
      cancel: (editor: Editor) => editor.key('Escape')
    }
  ])('undo does not bring back $name', ({ gesture, cancel }) => {
    const editor = setupEditor();
    const before = editor.diagram();

    gesture.begin(editor);
    editor.moveTo({ x: 1, y: 0 }, 0);
    editor.moveTo({ x: 2, y: 0 }, 0);
    cancel(editor);
    expect(editor.diagram().scene).toEqual(before.scene);

    editor.undo();
    expect(editor.diagram()).toEqual(before);
    expect(editor.history().canUndo).toBe(false);
  });
});
