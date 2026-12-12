(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FB_DASHBOARD_RUNTIME = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function countVisibleLinked(rows) {
    return Array.from(rows || []).reduce((counts, row) => {
      if (row.hidden) return counts;
      const kind = ['linked', 'warning', 'unlinked'].includes(row.dataset?.linked) ? row.dataset.linked : 'unlinked';
      counts[kind] += 1;
      return counts;
    }, {linked: 0, warning: 0, unlinked: 0});
  }
  return {countVisibleLinked};
});
