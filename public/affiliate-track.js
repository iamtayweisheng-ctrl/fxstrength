/* Sitewide affiliate-click tracking.
   Fires a Plausible "AffiliateClick" custom event for any outbound partner link
   marked with data-firm (and optional data-placement). One handler, delegated on
   the document (capture phase) so it also covers links inserted later.

   Props:
     firm      — the5ers | fundednext | e8 | ftmo | ...  (from data-firm)
     placement — home-block | prop-page | article | ...   (from data-placement)

   Requires the Plausible script (script.tagged-events.js) to be loaded on the page
   and the "AffiliateClick" goal to exist in the Plausible dashboard. Custom props
   need a plan that supports them; without props, Plausible still records the event. */
(function () {
  function track(firm, placement) {
    try {
      if (window.plausible) {
        window.plausible('AffiliateClick', {
          props: { firm: firm || 'unknown', placement: placement || 'unknown' }
        });
      }
    } catch (e) {}
  }
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[data-firm]') : null;
    if (!a) return;
    track(a.getAttribute('data-firm'), a.getAttribute('data-placement'));
  }, true);
})();
