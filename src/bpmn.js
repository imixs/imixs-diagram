import { parseXML, serializeXML, element, localName, childElements, attribute, textContent } from './xml.js';
import { computeLayout } from './layout.js';
import { routeEdge } from './router.js';

/**
 * BPMN 2.0 import and export of meta models, executable by the
 * Imixs-Workflow engine.
 *
 * A meta model is marked by the Imixs item 'workflow.type=meta' in its
 * definitions. The item is always written on export. On import, a file is
 * accepted if it carries this item or was written by this editor or by
 * Open-BPMN - so a model created in Open-BPMN becomes a meta model when it
 * is saved here. The diagram interchange part (DI) is ignored on import,
 * the auto layout is applied instead. On export, DI is generated from the
 * auto layout with the default sizes of Open-BPMN, so the file can still be
 * viewed there.
 *
 * Pure functions, DOM-free.
 */

/** Value of the 'exporter' attribute written by this editor. */
export const EXPORTER = 'imixs.meta.diagram';

/** Exporters whose files are accepted on import even without the model type item. */
export const ACCEPTED_EXPORTERS = [EXPORTER, 'org.openbpmn'];

/**
 * Imixs item of the definitions declaring the model type. It is always
 * written with the value META_MODEL_TYPE: the engine distinguishes meta models
 * from core models by this item, not by the exporter.
 */
export const MODEL_TYPE_ITEM = 'workflow.type';
export const META_MODEL_TYPE = 'meta';

/** Version written to 'exporterVersion'. */
export const EXPORTER_VERSION = '0.0.1';

const NAMESPACES = {
    'xmlns:bpmn2': 'http://www.omg.org/spec/BPMN/20100524/MODEL',
    'xmlns:bpmndi': 'http://www.omg.org/spec/BPMN/20100524/DI',
    'xmlns:dc': 'http://www.omg.org/spec/DD/20100524/DC',
    'xmlns:di': 'http://www.omg.org/spec/DD/20100524/DI',
    'xmlns:imixs': 'http://www.imixs.org/bpmn2',
    'xmlns:xs': 'http://www.w3.org/2001/XMLSchema',
    'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance'
};

const PROCESS_ID = 'process_1';

/** BPMN element per node type, and back. */
const BPMN_ELEMENTS = {
    start: 'startEvent',
    event: 'intermediateCatchEvent',
    task: 'task',
    gateway: 'exclusiveGateway',
    end: 'endEvent'
};
const NODE_TYPES = Object.fromEntries(Object.entries(BPMN_ELEMENTS).map(([type, name]) => [name, type]));

/** Model-level Imixs items and the diagram property they are stored in. */
const MODEL_ITEMS = {
    txtworkflowmodelversion: 'version',
    txtplugins: 'plugins',
    txtfieldmapping: 'fieldmapping'
};

/**
 * Imixs item of events: false hides the event from users (e.g. an event
 * that only receives a message). Written only if false; missing = public.
 */
const PUBLIC_ITEM = 'workflow.public';

/** Default sizes of Open-BPMN, used for the generated DI. */
const DI_SIZES = {
    start: { width: 36, height: 36, shape: 'circle' },
    event: { width: 36, height: 36, shape: 'circle' },
    end: { width: 36, height: 36, shape: 'circle' },
    gateway: { width: 50, height: 50, shape: 'diamond' },
    task: { width: 110, height: 50, shape: 'rect' }
};

/**
 * Returns the JSON model of a new meta model:
 * start → task → end, with the default Imixs configuration. There is no
 * init event: the first event the user processes in the task creates the
 * instance (an init event is only needed for a start from outside).
 */
export function newModel() {
    return {
        type: 'metamodel',
        properties: {
            name: 'New Process',
            documentation: '',
            version: 'default-en-1.0',
            plugins: [
                'org.imixs.workflow.engine.plugins.RulePlugin',
                'org.imixs.workflow.engine.plugins.SplitAndJoinPlugin',
                'org.imixs.workflow.engine.plugins.OwnerPlugin',
                'org.imixs.workflow.engine.plugins.ApproverPlugin',
                'org.imixs.workflow.engine.plugins.HistoryPlugin',
                'org.imixs.workflow.engine.plugins.ApplicationPlugin',
                'org.imixs.workflow.engine.plugins.IntervalPlugin',
                'org.imixs.workflow.engine.plugins.MailPlugin',
                'org.imixs.workflow.engine.plugins.ResultPlugin',
                'org.imixs.workflow.engine.plugins.MetaWorkflowPlugin'
            ],
            fieldmapping: ['Creator|$creator', 'Owner|$owner', 'Editor|$editor']
        },
        nodes: [
            { id: 'n1', type: 'start', x: 0, y: 0, properties: { name: 'Start' } },
            { id: 'n2', type: 'task', x: 0, y: 0, properties: { name: 'Task' } },
            { id: 'n3', type: 'end', x: 0, y: 0, properties: { name: 'End' } }
        ],
        edges: [
            { id: 'e1', source: 'n1', target: 'n2', properties: {} },
            { id: 'e2', source: 'n2', target: 'n3', properties: {} }
        ]
    };
}

/**
 * Converts a JSON model into a BPMN 2.0 document.
 *
 * @param {{properties:object, nodes:object[], edges:object[]}} model - see DiagramModel.toJSON()
 * @returns {string} BPMN 2.0 XML
 */
export function toBPMN(model) {
    const properties = model.properties || {};
    const extras = properties.bpmn || {};
    const processId = extras.process?.id || PROCESS_ID;
    const typeOf = id => model.nodes.find(node => node.id === id)?.type;
    const isConditional = edge => typeOf(edge.source) === 'gateway' &&
        model.edges.some(e => e.target === edge.source && typeOf(e.source) === 'event');

    const items = [...imixsItems(MODEL_ITEMS, properties, value => value !== undefined), modelTypeItem()];

    // Meta workflow messages: events refer to a bpmn2:message by its name. Messages
    // of the loaded file are kept unchanged (e.g. with documentation), missing ones are added.
    const passedIds = new Set((extras.elements || []).map(child => attribute(child, 'id')));
    const messageIds = new Map((extras.elements || [])
        .filter(child => localName(child.name) === 'message')
        .map(child => [attribute(child, 'name') || '', attribute(child, 'id')]));
    const known = messageIds.size;
    for (const node of model.nodes) {
        for (const name of node.type === 'event' ? node.properties.messages || [] : []) {
            if (!messageIds.has(name)) {
                let number = messageIds.size - known + 1;
                while (passedIds.has(`message_${number}`)) {
                    number++;
                }
                passedIds.add(`message_${number}`);
                messageIds.set(name, `message_${number}`);
            }
        }
    }
    const messages = [...messageIds].slice(known).map(([name, id]) => element('bpmn2:message', { id, name }));

    const flowNodes = model.nodes.map(node => withExtras(`bpmn2:${BPMN_ELEMENTS[node.type]}`, {
        id: node.id,
        name: node.properties.name || null,
        'imixs:processid': node.type === 'task' ? node.properties.processid : null,
        'imixs:activityid': node.type === 'event' ? node.properties.activityid : null,
        gatewayDirection: node.type === 'gateway' ? 'Diverging' : null
    }, node, node.type === 'event' && node.properties.public === false ? [publicItem()] : [], [
        ...model.edges.filter(edge => edge.target === node.id).map(edge => element('bpmn2:incoming', {}, [{ text: edge.id }])),
        ...model.edges.filter(edge => edge.source === node.id).map(edge => element('bpmn2:outgoing', {}, [{ text: edge.id }])),
        ...(node.type === 'event' ? node.properties.messages || [] : []).map((name, index) =>
            element('bpmn2:messageEventDefinition', { id: `definition_${node.id}_${index + 1}`, messageRef: messageIds.get(name) }))
    ]));

    const flows = model.edges.map(edge => withExtras('bpmn2:sequenceFlow', {
        id: edge.id,
        sourceRef: edge.source,
        targetRef: edge.target,
        name: edge.properties.name || null
    }, edge, [], isConditional(edge)
        ? [element('bpmn2:conditionExpression',
            { id: `expression_${edge.id}`, 'xsi:type': 'bpmn2:tFormalExpression' },
            [{ cdata: edge.properties.condition || '' }])]
        : []));

    const process = withExtras('bpmn2:process', { id: processId, name: properties.name || null, processType: 'Public' },
        { id: processId, properties: { documentation: properties.documentation, bpmn: extras.process } },
        [], [...flowNodes, ...flows]);

    const definitions = element('bpmn2:definitions', {
        ...NAMESPACES,
        ...extras.attributes,
        exporter: EXPORTER,
        exporterVersion: EXPORTER_VERSION,
        targetNamespace: 'http://www.imixs.org/bpmn2'
    }, [
        element('bpmn2:extensionElements', {}, [...items, ...(extras.extensions || [])]),
        ...(extras.elements || []),
        ...messages,
        process,
        diagramInterchange(model, processId, extras.di || [])
    ]);
    return serializeXML(definitions);
}

/**
 * Reads a BPMN 2.0 document written by toBPMN().
 *
 * Everything this module does not handle itself (unknown attributes,
 * extension elements such as imixs:items of an event, event definitions,
 * messages, further namespaces) is kept in `properties.bpmn` of the element
 * or the diagram and written back unchanged by toBPMN(). So a meta model
 * can be edited in Open-BPMN and in this editor alternately.
 *
 * @param {string} xml
 * @returns {{type:string, properties:object, nodes:object[], edges:object[]}} JSON model
 * @throws {Error} if the file is not a meta model written by this exporter
 */
export function fromBPMN(xml) {
    const root = parseXML(xml);
    if (localName(root.name) !== 'definitions') {
        throw new Error('The file is not a BPMN 2.0 model.');
    }
    const exporter = attribute(root, 'exporter');
    if (!isMetaModel(root) && !ACCEPTED_EXPORTERS.includes(exporter)) {
        throw new Error(`The BPMN model is not a meta model (exporter: ${exporter || 'unknown'}). ` +
            'It can only be opened in a BPMN modeler such as Open-BPMN.');
    }
    const processes = childElements(root, 'process');
    if (processes.length !== 1) {
        throw new Error(processes.length === 0
            ? 'The BPMN model contains no process.'
            : 'The BPMN model contains several processes (pools), which a meta model does not support.');
    }
    const process = processes[0];

    // Model level: known Imixs items become properties, everything else is kept
    const properties = {};
    const extensions = [];
    for (const extension of childElements(root, 'extensionElements')) {
        for (const child of childElements(extension)) {
            const isItem = localName(child.name) === 'item';
            if (isItem && attribute(child, 'name') === MODEL_TYPE_ITEM) {
                continue; // always written by toBPMN()
            }
            const key = isItem ? MODEL_ITEMS[attribute(child, 'name')] : undefined;
            if (key) {
                const values = childElements(child, 'value').map(textContent);
                properties[key] = key === 'version' ? values[0] || '' : values;
            } else {
                extensions.push(child);
            }
        }
    }
    Object.assign(properties, readProperties(process));
    const bpmn = {
        attributes: pick(root.attributes, key => !ROOT_ATTRIBUTES.includes(key)),
        extensions,
        elements: childElements(root).filter(child => !ROOT_CHILDREN.includes(localName(child.name))),
        process: compact({
            // Kept only if it differs, other elements (e.g. a collaboration) may refer to it
            id: attribute(process, 'id') !== PROCESS_ID ? attribute(process, 'id') : undefined,
            ...readExtras(process, PROCESS_ATTRIBUTES, [...ELEMENT_CHILDREN, 'sequenceFlow', ...Object.keys(NODE_TYPES)])
        })
    };
    const kept = compact(bpmn);
    if (kept) {
        properties.bpmn = kept;
    }

    const messageNames = new Map(childElements(root, 'message').map(message =>
        [attribute(message, 'id'), attribute(message, 'name') || '']));
    const nodes = [];
    const edges = [];
    for (const child of childElements(process)) {
        const name = localName(child.name);
        if (name === 'sequenceFlow') {
            const edge = {
                id: attribute(child, 'id'),
                source: attribute(child, 'sourceRef'),
                target: attribute(child, 'targetRef'),
                properties: readProperties(child)
            };
            const condition = childElements(child, 'conditionExpression')[0];
            if (condition) {
                edge.properties.condition = textContent(condition);
            }
            edges.push(edge);
        } else if (NODE_TYPES[name]) {
            const node = { id: attribute(child, 'id'), type: NODE_TYPES[name], x: 0, y: 0, properties: readProperties(child) };
            for (const key of ['processid', 'activityid']) {
                const value = attribute(child, key);
                if (value !== undefined) {
                    node.properties[key] = Number(value);
                }
            }
            if (node.type === 'event') {
                readEventMessages(node.properties, messageNames);
            }
            nodes.push(node);
        } else if (UNSUPPORTED_FLOW_ELEMENTS.includes(name)) {
            // Other elements (forms, data, annotations) are passed through with the process
            throw new Error(`The BPMN element '${name}' is not supported in a meta model.`);
        }
    }

    // Diagram interchange: ours is generated, the shapes and edges of passed through
    // elements (e.g. a form data object, its association, messages) are kept as they are
    const own = new Set([attribute(process, 'id'), ...nodes.map(node => node.id), ...edges.map(edge => edge.id)]);
    const planes = childElements(root, 'BPMNDiagram').flatMap(diagram => childElements(diagram, 'BPMNPlane'));
    const shapeOf = new Map(planes.flatMap(plane => childElements(plane))
        .map(child => [attribute(child, 'id'), attribute(child, 'bpmnElement')]));
    // An edge to one of our elements refers to the shape id we generate
    const ownShape = id => own.has(shapeOf.get(id)) ? `BPMNShape_${shapeOf.get(id)}` : id;
    const di = planes.flatMap(plane => childElements(plane))
        .filter(child => !own.has(attribute(child, 'bpmnElement')))
        .map(child => {
            const attributes = { ...child.attributes };
            for (const key of Object.keys(attributes)) {
                if (localName(key) === 'sourceElement' || localName(key) === 'targetElement') {
                    attributes[key] = ownShape(attributes[key]);
                }
            }
            return { ...child, attributes };
        });
    if (di.length > 0) {
        properties.bpmn = { ...properties.bpmn, di };
    }
    return { type: 'metamodel', properties, nodes, edges };
}

/**
 * Flow elements of BPMN that a meta model does not support. They are rejected
 * on import, because sequence flows to them could not be shown or edited.
 * All other unknown elements of the process (data objects, associations,
 * text annotations, …) are passed through unchanged.
 */
const UNSUPPORTED_FLOW_ELEMENTS = [
    'parallelGateway', 'inclusiveGateway', 'eventBasedGateway', 'complexGateway',
    'subProcess', 'adHocSubProcess', 'transaction', 'callActivity',
    'userTask', 'serviceTask', 'scriptTask', 'manualTask', 'sendTask', 'receiveTask', 'businessRuleTask',
    'intermediateThrowEvent', 'boundaryEvent'
];

/** Attributes of flow nodes and sequence flows handled by this module (local names). */
const ELEMENT_ATTRIBUTES = ['id', 'name', 'sourceRef', 'targetRef', 'processid', 'activityid', 'gatewayDirection'];

/** Child elements of flow nodes and sequence flows handled by this module (local names). */
const ELEMENT_CHILDREN = ['documentation', 'extensionElements', 'incoming', 'outgoing', 'conditionExpression'];

/** Attributes of the process handled by this module (local names). */
const PROCESS_ATTRIBUTES = ['id', 'name', 'processType'];

/** Attributes of the definitions element written by this module. */
const ROOT_ATTRIBUTES = [...Object.keys(NAMESPACES), 'exporter', 'exporterVersion', 'targetNamespace'];

/** Child elements of the definitions element handled by this module (local names). */
const ROOT_CHILDREN = ['extensionElements', 'process', 'BPMNDiagram'];

/** Name, documentation and pass-through content of a flow node or sequence flow. */
function readProperties(el) {
    const properties = {};
    const name = attribute(el, 'name');
    if (name) {
        properties.name = name;
    }
    const documentation = childElements(el, 'documentation')[0];
    if (documentation && textContent(documentation)) {
        properties.documentation = textContent(documentation);
    }
    const extras = localName(el.name) === 'process' ? undefined : readExtras(el, ELEMENT_ATTRIBUTES, ELEMENT_CHILDREN);
    if (extras) {
        properties.bpmn = extras;
    }
    return properties;
}

/**
 * Returns what this module does not handle itself: unknown attributes, the
 * content of extensionElements and unknown child elements. Undefined if
 * there is nothing to keep.
 */
function readExtras(el, knownAttributes, knownChildren) {
    return compact({
        attributes: pick(el.attributes, key => !knownAttributes.includes(localName(key))),
        extensions: childElements(el, 'extensionElements').flatMap(extension => childElements(extension)),
        elements: childElements(el).filter(child => !knownChildren.includes(localName(child.name)))
    });
}

/**
 * Moves the meta workflow messages of an event (message event definitions
 * referring to a known bpmn2:message) and the public flag from the kept
 * BPMN content into node properties.
 *
 * @param {object} properties - node properties
 * @param {Map<string, string>} messageNames - message id → name; the
 *   bpmn2:message elements themselves stay in the diagram's pass-through content
 */
function readEventMessages(properties, messageNames) {
    const extras = properties.bpmn;
    if (!extras) {
        return;
    }
    const messages = [];
    extras.elements = (extras.elements || []).filter(child => {
        const ref = attribute(child, 'messageRef');
        if (localName(child.name) !== 'messageEventDefinition' || !messageNames.has(ref)) {
            return true;
        }
        messages.push(messageNames.get(ref));
        return false;
    });
    if (messages.length > 0) {
        properties.messages = messages;
    }
    extras.extensions = (extras.extensions || []).filter(child => {
        if (localName(child.name) !== 'item' || attribute(child, 'name') !== PUBLIC_ITEM) {
            return true;
        }
        if (childElements(child, 'value').map(textContent)[0] === 'false') {
            properties.public = false;
        }
        return false;
    });
    const kept = compact(extras);
    if (kept) {
        properties.bpmn = kept;
    } else {
        delete properties.bpmn;
    }
}

/** The item that hides an event from users. */
/** The model type item marking the file as a meta model. */
function modelTypeItem() {
    return element('imixs:item', { name: MODEL_TYPE_ITEM, type: 'xs:string' },
        [element('imixs:value', {}, [{ cdata: META_MODEL_TYPE }])]);
}

/** Returns true if the definitions element carries the item workflow.type=meta. */
function isMetaModel(root) {
    return childElements(root, 'extensionElements')
        .flatMap(extension => childElements(extension, 'item'))
        .some(item => attribute(item, 'name') === MODEL_TYPE_ITEM &&
            childElements(item, 'value').map(textContent)[0]?.trim() === META_MODEL_TYPE);
}

function publicItem() {
    return element('imixs:item', { name: PUBLIC_ITEM, type: 'xs:boolean' },
        [element('imixs:value', {}, [{ text: 'false' }])]);
}

/**
 * Creates imixs:item elements for the properties named in the given map
 * (item name → property key) whose value passes the filter.
 */
function imixsItems(itemMap, properties, filter) {
    return Object.entries(itemMap)
        .filter(([, key]) => filter(properties[key]))
        .map(([name, key]) => element('imixs:item', { name, type: 'xs:string' },
            [].concat(properties[key]).map(value => element('imixs:value', {}, [{ cdata: String(value) }]))));
}

/**
 * Creates a BPMN element with documentation, the extension elements (the
 * given Imixs items and the kept ones), the given children and the kept
 * unknown elements, in BPMN schema order.
 */
function withExtras(name, attributes, owner, items, children) {
    const extras = owner.properties.bpmn || {};
    const extensions = [...items, ...(extras.extensions || [])];
    return element(name, { ...attributes, ...extras.attributes }, [
        documentation(owner),
        ...(extensions.length > 0 ? [element('bpmn2:extensionElements', {}, extensions)] : []),
        ...children,
        ...(extras.elements || [])
    ]);
}

function documentation(owner) {
    const text = owner.properties.documentation;
    return element('bpmn2:documentation', { id: `documentation_${owner.id}` }, text ? [{ cdata: text }] : []);
}

/** Object with the entries whose key matches the filter. */
function pick(object, filter) {
    return Object.fromEntries(Object.entries(object).filter(([key]) => filter(key)));
}

/** Removes empty arrays, empty objects and undefined values; undefined if nothing is left. */
function compact(object) {
    const result = {};
    for (const [key, value] of Object.entries(object)) {
        const empty = value === undefined ||
            (Array.isArray(value) && value.length === 0) ||
            (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
        if (!empty) {
            result[key] = value;
        }
    }
    return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Generates the BPMN diagram interchange (shapes and edge waypoints) from
 * the auto layout, using the default sizes of Open-BPMN. The kept DI of
 * passed through elements is appended unchanged.
 */
function diagramInterchange(model, processId, kept) {
    const typeOf = id => model.nodes.find(node => node.id === id).type;
    const layout = computeLayout(model.nodes, model.edges, id => DI_SIZES[typeOf(id)]);
    const bounds = id => ({ ...layout.positions.get(id), ...DI_SIZES[typeOf(id)] });

    const shapes = model.nodes.map(node => {
        const b = bounds(node.id);
        const children = [element('dc:Bounds', number({ height: b.height, width: b.width, x: b.x, y: b.y }))];
        if (node.type !== 'task') {
            // Labels of events and gateways are shown below the shape
            children.push(element('bpmndi:BPMNLabel', { id: `BPMNLabel_${node.id}` }, [
                element('dc:Bounds', number({ height: 20, width: 100, x: b.x + b.width / 2 - 50, y: b.y + b.height + 3 }))
            ]));
        }
        return element('bpmndi:BPMNShape', { bpmnElement: node.id, id: `BPMNShape_${node.id}` }, children);
    });

    const edges = model.edges.map(edge => {
        const source = bounds(edge.source);
        const target = bounds(edge.target);
        const route = routeEdge(edge.id, source, target, layout);
        return element('bpmndi:BPMNEdge', {
            bpmnElement: edge.id,
            id: `BPMNEdge_${edge.id}`,
            sourceElement: `BPMNShape_${edge.source}`,
            targetElement: `BPMNShape_${edge.target}`
        }, route.map(point => element('di:waypoint', number({ x: point.x, y: point.y }))));
    });

    return element('bpmndi:BPMNDiagram', { id: 'BPMNDiagram_1', name: 'Imixs-Diagram' }, [
        element('bpmndi:BPMNPlane', { bpmnElement: processId, id: 'BPMNPlane_1' }, [...shapes, ...edges, ...kept])
    ]);
}

/** Formats numbers like Open-BPMN does ("36.0"). */
function number(values) {
    return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, (Math.round(value * 10) / 10).toFixed(1)]));
}
