import { UI } from './ui.js';
import { getPinsCache } from './modal.js';
import { PIN_STATUSES } from './config.js';

let initialized = false;
let simulation = null;
let svg = null;
let containerG = null;
let currentNodes = [];
let currentEdges = [];
let filters = { statuses: {}, showEdges: true, showLabels: true, isolatedOnly: false, criticalOnly: false };
let onOpenPinCallback = null;

const NODE_COLORS = {
  'Active':            '#3DDC97',
  'Damaged':           '#FF5C5C',
  'Under Maintenance': '#FFB224',
  'Unknown':           '#B8C4DA',
};

// --- Haversine ---
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// --- Overlap area (lens formula) ---
function overlapArea(r1, r2, d) {
  if (d >= r1 + r2) return 0;
  if (d <= Math.abs(r1 - r2)) return Math.PI * Math.min(r1, r2) ** 2;
  const a = Math.acos((d * d + r1 * r1 - r2 * r2) / (2 * d * r1));
  const b = Math.acos((d * d + r2 * r2 - r1 * r1) / (2 * d * r2));
  return r1 * r1 * a + r2 * r2 * b -
    0.5 * Math.sqrt((-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2));
}

// --- Build graph data from pins ---
function buildGraphData() {
  const cache = getPinsCache();
  const pins = Object.values(cache);

  const nodes = pins.map(function (p) {
    return {
      id: p.id,
      name: p.name || 'Unnamed tower',
      status: p.status,
      radius_m: p.radius_m || 0,
      lat: p.lat,
      lng: p.lng,
      frequency_ghz: p.frequency_ghz,
      power_dbm: p.power_dbm,
      verified: p.verified,
      dispute_flag: p.dispute_flag,
      cell_type: p.cell_type,
      centrality: 0,
      normalizedCentrality: 0,
    };
  });

  const edges = [];
  for (let i = 0; i < pins.length; i++) {
    for (let j = i + 1; j < pins.length; j++) {
      const ri = pins[i].radius_m || 0;
      const rj = pins[j].radius_m || 0;
      if (ri === 0 && rj === 0) continue;
      const d = haversine(pins[i].lat, pins[i].lng, pins[j].lat, pins[j].lng);
      const combined = ri + rj;
      if (d < combined && combined > 0) {
        edges.push({
          source: pins[i].id,
          target: pins[j].id,
          overlap_m2: overlapArea(ri, rj, d),
          distance_m: Math.round(d),
        });
      }
    }
  }

  // Compute centrality
  const degree = {};
  nodes.forEach(function (n) { degree[n.id] = 0; });
  edges.forEach(function (e) {
    degree[typeof e.source === 'object' ? e.source.id : e.source]++;
    degree[typeof e.target === 'object' ? e.target.id : e.target]++;
  });
  const maxDeg = Math.max(1, Math.max.apply(null, Object.values(degree)));
  nodes.forEach(function (n) {
    n.centrality = degree[n.id] || 0;
    n.normalizedCentrality = n.centrality / maxDeg;
  });

  return { nodes: nodes, edges: edges };
}

// --- Initialize D3 graph ---
function initD3() {
  const el = UI.graphView;
  const w = el.clientWidth;
  const h = el.clientHeight;

  svg = d3.select(el).append('svg')
    .attr('width', '100%')
    .attr('height', '100%')
    .attr('viewBox', '0 0 ' + w + ' ' + h);

  containerG = svg.append('g');

  svg.call(d3.zoom()
    .scaleExtent([0.2, 4])
    .on('zoom', function (e) { containerG.attr('transform', e.transform); })
  );

  // Edge group, node group, label group (order = z-order)
  containerG.append('g').attr('class', 'edges-g');
  containerG.append('g').attr('class', 'nodes-g');
  containerG.append('g').attr('class', 'labels-g');
  containerG.append('g').attr('class', 'pulse-g');
}

function renderGraph() {
  const data = buildGraphData();
  currentNodes = data.nodes;
  currentEdges = data.edges;

  const el = UI.graphView;
  const w = el.clientWidth || window.innerWidth;
  const h = el.clientHeight || window.innerHeight;

  // Scales
  const maxRadius = Math.max(1, d3.max(currentNodes, function (d) { return d.radius_m; }) || 1);
  const nodeScale = d3.scaleSqrt().domain([0, maxRadius]).range([6, 32]);

  const maxOverlap = Math.max(1, d3.max(currentEdges, function (d) { return d.overlap_m2; }) || 1);
  const edgeThick = d3.scaleLinear().domain([0, maxOverlap]).range([0.5, 6]);
  const edgeColor = d3.scaleLinear().domain([0, maxOverlap * 0.5, maxOverlap]).range(['#1A2438', '#FFB224', '#FF5C5C']);

  // Apply filters
  const visibleNodes = currentNodes.filter(function (n) {
    if (filters.statuses[n.status] === false) return false;
    if (filters.isolatedOnly && n.centrality > 0) return false;
    if (filters.criticalOnly && n.normalizedCentrality <= 0.8) return false;
    return true;
  });
  const visibleIds = new Set(visibleNodes.map(function (n) { return n.id; }));
  const visibleEdges = filters.showEdges ? currentEdges.filter(function (e) {
    const sid = typeof e.source === 'object' ? e.source.id : e.source;
    const tid = typeof e.target === 'object' ? e.target.id : e.target;
    return visibleIds.has(sid) && visibleIds.has(tid);
  }) : [];

  // Stop previous simulation
  if (simulation) simulation.stop();

  // Edges
  const edgesG = containerG.select('.edges-g');
  edgesG.selectAll('line').remove();
  const link = edgesG.selectAll('line').data(visibleEdges).join('line')
    .attr('stroke', function (d) { return edgeColor(d.overlap_m2); })
    .attr('stroke-width', function (d) { return edgeThick(d.overlap_m2); })
    .attr('stroke-opacity', 0.8);

  // Nodes
  const nodesG = containerG.select('.nodes-g');
  nodesG.selectAll('circle').remove();
  const node = nodesG.selectAll('circle').data(visibleNodes, function (d) { return d.id; }).join('circle')
    .attr('r', function (d) { return nodeScale(d.radius_m); })
    .attr('fill', function (d) { return NODE_COLORS[d.status] || '#3A486A'; })
    .attr('stroke', function (d) {
      if (d.verified) return '#3DDC97';
      if (d.dispute_flag) return '#ff9900';
      return '#2a2a2a';
    })
    .attr('stroke-width', 2)
    .attr('cursor', 'pointer')
    .on('click', function (event, d) {
      event.stopPropagation();
      showNodePanel(d);
    })
    .call(d3.drag()
      .on('start', function (event, d) {
        if (!event.active) simulation.alphaTarget(0.3).restart();
        d.fx = d.x; d.fy = d.y;
      })
      .on('drag', function (event, d) {
        d.fx = event.x; d.fy = event.y;
      })
      .on('end', function (event, d) {
        if (!event.active) simulation.alphaTarget(0);
        d.fx = null; d.fy = null;
      })
    );

  // Labels
  const labelsG = containerG.select('.labels-g');
  labelsG.selectAll('text').remove();
  if (filters.showLabels) {
    labelsG.selectAll('text').data(visibleNodes, function (d) { return d.id; }).join('text')
      .text(function (d) { return d.name.toUpperCase().slice(0, 12); })
      .attr('font-family', 'Sofia Sans, system-ui, sans-serif')
      .attr('font-size', '9px')
      .attr('fill', '#A3B0C9')
      .attr('text-anchor', 'middle')
      .attr('dy', function (d) { return nodeScale(d.radius_m) + 12; });
  }

  // Pulse rings on critical nodes
  const pulseG = containerG.select('.pulse-g');
  pulseG.selectAll('circle').remove();
  pulseG.selectAll('circle')
    .data(visibleNodes.filter(function (d) { return d.normalizedCentrality > 0.8; }))
    .join('circle')
    .attr('class', 'pulse-ring')
    .attr('r', function (d) { return nodeScale(d.radius_m) + 4; })
    .attr('fill', 'none')
    .attr('stroke', '#FF5C5C')
    .attr('stroke-width', 1)
    .attr('opacity', 0.6);

  // Simulation
  simulation = d3.forceSimulation(visibleNodes)
    .force('link', d3.forceLink(visibleEdges).id(function (d) { return d.id; })
      .distance(function (d) { return 80 + (d.distance_m / 100); }))
    .force('charge', d3.forceManyBody().strength(-200))
    .force('center', d3.forceCenter(w / 2, h / 2))
    .force('collision', d3.forceCollide().radius(function (d) { return nodeScale(d.radius_m) + 8; }))
    .on('tick', function () {
      link
        .attr('x1', function (d) { return d.source.x; })
        .attr('y1', function (d) { return d.source.y; })
        .attr('x2', function (d) { return d.target.x; })
        .attr('y2', function (d) { return d.target.y; });
      node
        .attr('cx', function (d) { return d.x; })
        .attr('cy', function (d) { return d.y; });
      labelsG.selectAll('text')
        .attr('x', function (d) { return d.x; })
        .attr('y', function (d) { return d.y; });
      pulseG.selectAll('circle')
        .attr('cx', function (d) { return d.x; })
        .attr('cy', function (d) { return d.y; });
    });
}

// --- Filter bar ---
function buildFilterBar() {
  const bar = UI.graphFilters;
  bar.textContent = '';

  // Status toggles
  const statusRow = document.createElement('div');
  statusRow.className = 'graph-filter-row';

  const statusLabel = document.createElement('span');
  statusLabel.className = 'graph-filter-label';
  statusLabel.textContent = 'Status:';
  statusRow.appendChild(statusLabel);

  PIN_STATUSES.forEach(function (s) {
    if (filters.statuses[s.value] === undefined) filters.statuses[s.value] = true;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'graph-filter-btn' + (filters.statuses[s.value] ? ' active' : '');
    btn.textContent = (filters.statuses[s.value] ? '[\u2713] ' : '[\u25CB] ') + s.label.toUpperCase();
    btn.addEventListener('click', function () {
      filters.statuses[s.value] = !filters.statuses[s.value];
      btn.classList.toggle('active', filters.statuses[s.value]);
      btn.textContent = (filters.statuses[s.value] ? '[\u2713] ' : '[\u25CB] ') + s.label.toUpperCase();
      renderGraph();
    });
    statusRow.appendChild(btn);
  });
  bar.appendChild(statusRow);

  // Show toggles
  const showRow = document.createElement('div');
  showRow.className = 'graph-filter-row';

  const showLabel = document.createElement('span');
  showLabel.className = 'graph-filter-label';
  showLabel.textContent = 'Show:';
  showRow.appendChild(showLabel);

  const toggles = [
    { key: 'showEdges', label: 'Links', initial: true },
    { key: 'showLabels', label: 'Names', initial: true },
    { key: 'isolatedOnly', label: 'Isolated only', initial: false },
    { key: 'criticalOnly', label: 'Critical only', initial: false },
  ];

  toggles.forEach(function (t) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'graph-filter-btn' + (filters[t.key] ? ' active' : '');
    btn.textContent = (filters[t.key] ? '[\u2713] ' : '[\u25CB] ') + t.label;
    btn.addEventListener('click', function () {
      filters[t.key] = !filters[t.key];
      btn.classList.toggle('active', filters[t.key]);
      btn.textContent = (filters[t.key] ? '[\u2713] ' : '[\u25CB] ') + t.label;
      renderGraph();
    });
    showRow.appendChild(btn);
  });
  bar.appendChild(showRow);
}

// --- Node detail panel ---
function showNodePanel(node) {
  const body = UI.nodePanelBody;
  body.textContent = '';

  const grid = document.createElement('div');
  grid.className = 'data-grid';

  function addRow(label, value) {
    const lbl = document.createElement('span');
    lbl.className = 'data-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    const val = document.createElement('span');
    val.className = 'data-value';
    val.textContent = ': ' + value;
    grid.appendChild(val);
  }

  addRow('TOWER_ID', node.name);
  addRow('Status', node.status);

  const centralityLabel = node.normalizedCentrality > 0.8 ? ' [CRITICAL]' : '';
  addRow('Centrality', node.normalizedCentrality.toFixed(2) + centralityLabel);
  addRow('Links', node.centrality + (node.centrality === 1 ? ' tower' : ' towers'));

  if (node.frequency_ghz) addRow('Band', node.frequency_ghz + ' GHz');
  if (node.radius_m) addRow('Reach', node.radius_m + ' m');
  if (node.cell_type) addRow('Cell type', node.cell_type.toUpperCase());

  body.appendChild(grid);

  // Connected towers
  const connected = currentEdges.filter(function (e) {
    const sid = typeof e.source === 'object' ? e.source.id : e.source;
    const tid = typeof e.target === 'object' ? e.target.id : e.target;
    return sid === node.id || tid === node.id;
  });

  if (connected.length) {
    const section = document.createElement('div');
    section.className = 'node-panel-connections';

    const heading = document.createElement('div');
    heading.className = 'node-panel-subheading';
    heading.textContent = 'Connected to:';
    section.appendChild(heading);

    connected.forEach(function (e) {
      const otherId = (typeof e.source === 'object' ? e.source.id : e.source) === node.id
        ? (typeof e.target === 'object' ? e.target.id : e.target)
        : (typeof e.source === 'object' ? e.source.id : e.source);
      const other = currentNodes.find(function (n) { return n.id === otherId; });
      if (!other) return;

      const row = document.createElement('div');
      row.className = 'node-panel-conn-row';
      const dot = document.createElement('span');
      dot.style.color = NODE_COLORS[other.status] || '#B8C4DA';
      dot.textContent = '\u25CF ';
      row.appendChild(dot);
      const txt = document.createTextNode(other.name.toUpperCase().slice(0, 20) + '  [' + other.status.toUpperCase() + ']');
      row.appendChild(txt);
      section.appendChild(row);
    });
    body.appendChild(section);
  }

  // Open pin button
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'node-panel-open-btn';
  openBtn.textContent = 'Show on the map';
  openBtn.addEventListener('click', function () {
    if (onOpenPinCallback) onOpenPinCallback(node.id);
  });
  body.appendChild(openBtn);

  UI.nodePanel.classList.add('open');
}

// --- Public API ---
export function initGraph(openPinCallback) {
  onOpenPinCallback = openPinCallback;
  UI.nodePanelClose.addEventListener('click', function () {
    UI.nodePanel.classList.remove('open');
  });
}

export function showGraph() {
  document.getElementById('map').style.display = 'none';
  UI.graphView.style.display = 'block';

  if (!initialized) {
    initD3();
    buildFilterBar();
    initialized = true;
  }
  renderGraph();
}

export function hideGraph() {
  UI.graphView.style.display = 'none';
  document.getElementById('map').style.display = '';
  UI.nodePanel.classList.remove('open');
  if (simulation) simulation.stop();
}

export function isGraphVisible() {
  return UI.graphView.style.display !== 'none';
}

export function refreshGraph() {
  if (initialized && isGraphVisible()) renderGraph();
}
