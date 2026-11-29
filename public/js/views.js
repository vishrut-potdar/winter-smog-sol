/**
 * @fileoverview Barrel aggregator for dashboard view modules and full-dashboard render synchronization.
 */

import { state } from './state.js';
import { drawSkyFrame } from './sky.js';
import { renderTimeline, renderAirPanel } from './charts.js';
import { renderChat } from './assistant.js';
import {
  renderHero,
  renderConditionWheel,
  renderPlanner,
  renderRadarAlerts,
  renderNotifications
} from './views-now.js';
import { renderIndoor } from './views-indoor.js';
import { renderCommuteGraph } from './charts.js';
import { renderTrips, selectCommuteMode } from './views-commute.js';
import { renderCommunity, renderSourcesAndScience, renderOffline } from './views-community.js';

export { startClock, setNotifOpen, renderNotifications, setNowNavigateHandler } from './views-now.js';
export { renderIndoor, populateSelectors, openProfileModal, handleProfileSubmit } from './views-indoor.js';
export { calculateImpact, syncCommuteDefaults, handleLogTrip, handleClearTrips } from './views-commute.js';
export {
  renderCommunity,
  renderOffline,
  handleCopyPlan,
  handleDownloadPlan,
  handleHotspotSubmit,
  handleSaveSnapshot,
  handleExportPack,
  handleImportPack,
  handleClearSnapshots
} from './views-community.js';

/**
 * Re-renders all dashboard sections, charts, alerts, assistant transcript, and sky backdrop.
 */
export function renderAll() {
  renderHero();
  renderTimeline(state.session.forecast);
  renderAirPanel();
  renderConditionWheel();
  renderPlanner();
  renderRadarAlerts();
  renderIndoor();
  renderCommuteGraph(selectCommuteMode);
  renderTrips();
  renderCommunity();
  renderSourcesAndScience();
  renderOffline(renderAll);
  renderNotifications();
  renderChat();
  drawSkyFrame();
}
