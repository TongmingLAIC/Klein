<%@ page contentType="text/html;charset=UTF-8" %>
<!-- Synthetic, repository-owned parser fixture. Not a real application or acceptance record. -->
<html><body>
<form id="addForm">
  <input id="add_name" name="studentid" class="easyui-combobox" data-options="required:true">
  <input id="add_course" name="courseid" class="easyui-combobox">
  <input id="add_score" name="score" class="easyui-numberbox">
</form>
<form id="importForm" method="post" action="ScoreServlet?method=ImportScore">
  <input id="import_file" name="importScore" type="file">
  <button type="submit">Import</button>
</form>
<table id="scores"></table>
<script>
$('#scores').datagrid({url:'ScoreServlet?method=ScoreList'});
function addScore() {
  if (!$('#addForm').form('validate')) return;
  $.ajax({type:'POST',url:'ScoreServlet?method=AddScore&t='+Date.now(),data:$('#addForm').serialize()});
}
function importScores() { $('#importForm').submit(); }
</script>
</body></html>
