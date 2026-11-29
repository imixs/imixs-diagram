import { DiagramModel } from './model.js';
import { NodeLayer } from './nodes.js';
import { EdgeLayer } from './edges.js';
import { Editor } from './editor.js';
import { PanZoom } from './panzoom.js';
import { PropertyPanel } from './properties.js';
import { BubbleNavigator } from './bubbles.js';
import { toBPMN, fromBPMN } from './bpmn.js';
import { getDiagramType } from './types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Creates a diagram inside the given host element.
 *
 * Three kinds of diagrams are supported, selected by the `type` of the model;
 * their differences are described in the type profiles (src/types.js):
 *  - 'metamodel' (default): Imixs process editor with action bar and a
 *    floating property panel (double click), stored as BPMN 2.0
 *  - 'orgchart': org chart with a top-down tree layout; a double click shows
 *    the roles of a unit, "Edit" fires onOpen() so the host can open its own form
 *  - 'skillmap': skill map as nested bubbles (circle packing); clicking a
 *    bubble zooms into it, the background or Esc zooms out
 *
 * Every structural change of the model triggers a new layout. The computed
 * positions are written back to the model (change reason 'layout'), then
 * all views re-render. Property changes only re-render, without layout.
 *
 * @param {HTMLElement} element - host element, must be attached to the document
 * @param {string|object} [source] - BPMN 2.0 XML written by Imixs-Diagram, a JSON model
 *   ({ type, properties, nodes, edges }), or nothing for a new meta model
 * @param {{propertyPanel?: boolean, workflows?: Object<string, string[]>}} [options] - `propertyPanel:
 *   false` hides the property panel of the diagram type; `workflows` lists the core workflows (group
 *   name → message names) offered for the messages of meta workflow events
 * @throws {Error} if the BPMN file was not created by Imixs-Diagram
 */
export function createDiagram(element, source, options = {}) {
    let data = typeof source === 'string' ? fromBPMN(source) : source || getDiagramType().create();
    const type = data.type || 'metamodel';
    const profile = getDiagramType(type);
    if (profile.tree && !data.nodes?.length) {
        // A tree always has its root
        const empty = profile.create();
        data = { ...empty, ...data, nodes: empty.nodes, edges: [] };
    }

    element.classList.add('imixs-editor', `imixs-editor--${type}`);
    const canvas = document.createElement('div');
    canvas.className = `imixs-diagram imixs-diagram--${type}`;
    canvas.tabIndex = 0;
    element.append(canvas);

    // Edges are drawn below the nodes, so arrow heads end at the node border
    const content = document.createElement('div');
    content.className = 'imixs-diagram__content';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'imixs-diagram__edges');
    const nodeContainer = document.createElement('div');
    nodeContainer.className = 'imixs-diagram__nodes';
    content.append(svg, nodeContainer);
    canvas.append(content);

    const model = new DiagramModel(data);
    // A loaded model is taken as it is, rule errors are only reported
    const warnErrors = () => {
        const errors = model.validate().filter(problem => problem.severity === 'error');
        if (errors.length > 0) {
            console.warn(`Imixs-Diagram: the loaded ${model.type} violates its rules`, errors);
        }
    };
    warnErrors();
    const nodeLayer = new NodeLayer(nodeContainer, model);
    const edgeLayer = new EdgeLayer(svg, model, nodeLayer);
    let layout = null;
    const panZoom = new PanZoom(canvas, content, () => ({ width: layout.width, height: layout.height }),
        { panOnNodes: profile.panOnNodes });
    const editor = new Editor(canvas, content, model, nodeLayer, edgeLayer, panZoom, profile.editor);
    // Host rectangle of a selected element, the anchor of the floating property panel
    const anchorOf = selection => {
        if (!selection || profile.panel?.anchored === false) {
            return null;
        }
        const scale = panZoom.view.scale;
        const bounds = selection.kind === 'node'
            ? nodeLayer.getBounds(selection.id)
            : { x: selection.x, y: selection.y, width: 0, height: 0 };
        const point = panZoom.toScreen(bounds);
        return { x: point.x, y: point.y, width: bounds.width * scale, height: bounds.height * scale };
    };
    const propertyPanel = profile.panel && options.propertyPanel !== false
        ? new PropertyPanel(canvas, model, anchorOf, profile.panel)
        : null;
    if (options.workflows) {
        propertyPanel?.setWorkflows(options.workflows);
    }
    const openListeners = [];
    const open = node => openListeners.forEach(callback => callback(structuredClone(node)));
    const navigator = profile.bubbles
        ? new BubbleNavigator(canvas, model, nodeLayer, panZoom, () => layout, { onEdit: open })
        : null;
    panZoom.onChange(() => {
        editor.updatePosition();
        propertyPanel?.updatePosition();
    });
    // The open panel follows the selection; a click on the empty canvas closes it
    editor.onSelectionChange(selection => {
        if (selection) {
            propertyPanel?.show(selection);
        } else {
            propertyPanel?.close();
        }
    });
    const openNode = selection => {
        const node = selection?.kind === 'node' ? model.getNode(selection.id) : null;
        if (node) {
            open(node);
        }
    };
    // Double click: the property panel, or the host's form if there is no panel
    editor.onEditRequest(selection => {
        if (!propertyPanel) {
            openNode(selection);
            return;
        }
        propertyPanel.open(selection);
        propertyPanel.focus();
    });
    // "Edit" button (org chart): the host's form
    editor.onOpenRequest(openNode);

    const relayout = () => {
        // Nodes must exist in the DOM before their CSS size can be measured
        nodeLayer.render();
        layout = profile.layout(model.nodes, model.edges, id => nodeLayer.getSize(id));
        model.applyLayout(layout.positions);
    };

    model.addEventListener('change', event => {
        const reason = event.detail.reason;
        // Boxes that grow with their text need a new layout after property changes
        if (reason !== 'layout' && (reason !== 'properties' || profile.relayoutOnProperties)) {
            relayout();
            if (reason === 'undo' || reason === 'redo' || reason === 'replace') {
                // The selection may be unchanged, but its values are not
                propertyPanel?.show(editor.selection);
            }
            return;
        }
        content.style.width = layout.width + 'px';
        content.style.height = layout.height + 'px';
        nodeLayer.render(layout);
        edgeLayer.render(layout);
        editor.render();
        navigator?.render();
        propertyPanel?.updatePosition();
    });
    if (navigator) {
        // The first camera position is set without animation
        navigator.animateCamera = false;
    }
    const undoButton = panZoom.addButton('↶', 'Undo (Ctrl+Z)', () => model.undo(), true);
    const redoButton = panZoom.addButton('↷', 'Redo (Ctrl+Y)', () => model.redo(), true);
    const updateHistoryButtons = () => {
        undoButton.disabled = !model.canUndo();
        redoButton.disabled = !model.canRedo();
    };
    model.addEventListener('change', updateHistoryButtons);
    updateHistoryButtons();

    if (propertyPanel && profile.panel.diagramProperties) {
        // Diagram properties: ⚙ button or double click on the empty canvas
        panZoom.addButton('⚙', 'Process properties (double click on the canvas)',
            () => propertyPanel.open(null), true);
        canvas.addEventListener('dblclick', event => {
            if (!event.target.closest('.imixs-node, .imixs-edge-group, .imixs-properties, .imixs-actions, .imixs-zoom')) {
                propertyPanel.open(null);
                propertyPanel.focus();
            }
        });
    }

    // Ctrl+Z undo, Ctrl+Y / Ctrl+Shift+Z redo. Text fields keep their own undo.
    canvas.addEventListener('keydown', event => {
        if (!(event.ctrlKey || event.metaKey) || event.target.closest('input, select, textarea')) {
            return;
        }
        const key = event.key.toLowerCase();
        if (key === 'z' && !event.shiftKey) {
            event.preventDefault();
            model.undo();
        } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
            event.preventDefault();
            model.redo();
        }
    });

    relayout();
    if (!navigator) {
        panZoom.fitOnLoad();
    }

    return {
        /** Returns the current model as plain JSON. */
        getModel: () => model.toJSON(),

        /** Returns the current meta model as BPMN 2.0 XML, ready to be saved. */
        getBPMN: () => {
            if (!profile.bpmn) {
                throw new Error('BPMN export is only available for meta models.');
            }
            return toBPMN(model.toJSON());
        },

        /**
         * Sets the core workflows offered for the messages of meta workflow
         * events, as { group: [message names] }, e.g. after loading them from the server.
         */
        setWorkflows: workflows => propertyPanel?.setWorkflows(workflows),

        /**
         * Replaces the model by a meta model in BPMN 2.0 XML, e.g. after the host
         * changed it on the server. The replacement can be undone.
         *
         * @throws {Error} if the BPMN file is rejected; the model stays unchanged
         */
        loadBPMN: xml => {
            if (!profile.bpmn) {
                throw new Error('BPMN import is only available for meta models.');
            }
            model.replace(fromBPMN(xml));
            warnErrors();
        },

        /** Undoes the last change; returns false if there is nothing to undo. */
        undo: () => model.undo(),

        /** Redoes the last undone change; returns false if there is nothing to redo. */
        redo: () => model.redo(),

        /** Returns the problems of the model ({ id, severity, message }), e.g. before saving. */
        validate: () => model.validate(),

        /**
         * Sets a property of a node, an edge or (id null) the diagram, e.g. the
         * name of an org unit after the host saved its form.
         */
        setProperty: (id, key, value) => model.setProperty(id, key, value),

        /** Registers a callback that receives the current model after each change. */
        onChange: callback => model.addEventListener('change', () => callback(model.toJSON())),

        /** Registers a callback that receives a copy of a node when it is opened by double click. */
        onOpen: callback => openListeners.push(callback)
    };
}
