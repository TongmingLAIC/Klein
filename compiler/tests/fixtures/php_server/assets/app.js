function confirmDelete() {
  if (!window.confirm("确定删除这张发票？")) return;
  fetch("/index.php?module=invoice&action=delete", { method: "POST", body: "id=1" });
}
window.addEventListener("load", function () {
  fetch("/index.php?module=stats&action=summary");
});
