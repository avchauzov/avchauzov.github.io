// add bootstrap classes to tables
$(document).ready(function () {
  $("table").each(function () {
    if (determineComputedTheme() == "dark") {
      $(this).addClass("table-dark");
    } else {
      $(this).removeClass("table-dark");
    }

    // only select tables that are not inside an element with "news" (about page) or "card" (cv page) class
    if (
      $(this).parents('[class*="news"]').length == 0 &&
      $(this).parents('[class*="card"]').length == 0 &&
      $(this).parents('[class*="archive"]').length == 0 &&
      $(this).parents("code").length == 0
    ) {
      // make table use bootstrap-table
      $(this).attr("data-toggle", "table");
      // add some classes to make the table look better
      // $(this).addClass('table-sm');
      $(this).addClass("table-hover");
    }
  });

  // Article tables only. A table that fits the prose column keeps its
  // content width. A wider one scrolls inside the article grid.
  const placeArticleTables = () => {
    const grid = document.querySelector("article.post #markdown-content");
    if (!grid) return;
    const prose = grid.querySelector("p, ul, ol");
    const proseWidth = prose ? prose.getBoundingClientRect().width : grid.clientWidth;
    grid.querySelectorAll(":scope > table").forEach((table) => {
      table.style.width = "max-content";
      table.style.maxWidth = "none";
      const natural = table.getBoundingClientRect().width;
      table.style.width = "";
      table.style.maxWidth = "";
      if (natural > proseWidth + 1) {
        const wrap = document.createElement("div");
        wrap.className = "table-scroll";
        table.before(wrap);
        wrap.appendChild(table);
      } else {
        table.classList.add("table-compact");
      }
    });
  };
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(placeArticleTables);
  } else {
    placeArticleTables();
  }
});
