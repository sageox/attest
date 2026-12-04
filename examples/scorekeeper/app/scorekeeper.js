const score = document.querySelector("#score");

document.querySelector("#add").addEventListener("click", () => {
  score.value = String(Number(score.value) + 1);
});

document.querySelector("#remove").addEventListener("click", () => {
  score.value = String(Math.max(0, Number(score.value) - 1));
});

document.querySelector("#reset").addEventListener("click", () => {
  score.value = "0";
});
