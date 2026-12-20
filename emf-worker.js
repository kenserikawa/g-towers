// EMF Tower-Centric Computation Web Worker
// Generates fixed heat points radiating from each tower's coordinates.
// Runs once per pin change — never on zoom/pan.

function dBmToWatts(dBm) {
  return Math.pow(10, (dBm - 30) / 10);
}

function getAttenuation(ghz) {
  if (ghz <= 1) return 0.85;
  if (ghz <= 6) return 1.0;
  if (ghz <= 30) return 1.6;
  return 2.1;
}

function generateTowerHeatPoints(pin) {
  var points = [];
  var watts = dBmToWatts(pin.power_dbm);
  var atten = getAttenuation(pin.frequency_ghz);

  // Effective range: distance where signal drops below noise floor
  var noiseFloor = 1e-12; // W/m² minimum threshold
  var maxRange = Math.sqrt((watts * atten) / (4 * Math.PI * noiseFloor));
  var effectiveRange = Math.min(maxRange, pin.radius_m || 1000);

  // Sample radially outward from tower in concentric rings
  var rings = 14;
  var segments = 28;
  var cosLat = Math.cos(pin.lat * Math.PI / 180);

  for (var r = 1; r <= rings; r++) {
    var distM = (effectiveRange / rings) * r;

    for (var s = 0; s < segments; s++) {
      var angle = (2 * Math.PI / segments) * s;

      var dLat = (distM * Math.cos(angle)) / 111320;
      var dLng = (distM * Math.sin(angle)) / (111320 * cosLat);

      var score = (watts * atten) / (4 * Math.PI * distM * distM);
      points.push([pin.lat + dLat, pin.lng + dLng, score]);
    }
  }

  // Tower center — use 1m distance to avoid division by zero
  points.push([pin.lat, pin.lng, (watts * atten) / (4 * Math.PI)]);

  return points;
}

self.onmessage = function (e) {
  var towers = e.data.towers;
  var points = [];
  var maxScore = 0;

  for (var i = 0; i < towers.length; i++) {
    var towerPoints = generateTowerHeatPoints(towers[i]);
    for (var j = 0; j < towerPoints.length; j++) {
      points.push(towerPoints[j]);
      if (towerPoints[j][2] > maxScore) maxScore = towerPoints[j][2];
    }
  }

  self.postMessage({ points: points, maxScore: maxScore });
};
