/** The demo is loaded when it comes near: the rest of the page needs no script. */
const demo = document.querySelector("#demo");
const wait = document.querySelector("#wait");
wait.hidden = false;
new IntersectionObserver(
  async ([entry], observer) => {
    if (!entry.isIntersecting) return;
    observer.disconnect();
    try {
      await (await import("./demo.js")).start();
      wait.hidden = true;
    } catch (error) {
      console.error(error);
      wait.textContent = "The demo could not start in this browser.";
    }
  },
  { rootMargin: "300px" },
).observe(demo);
