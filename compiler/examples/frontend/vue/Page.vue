<template>
  <form @submit.prevent="submit">
    <input v-model="userId" required />
    <button type="submit">Assign asset</button>
  </form>
</template>
<script setup lang="ts">
import { ref } from 'vue';
import { useRoute } from 'vue-router';
import { assign } from './api';
const userId = ref('');
const route = useRoute();
async function submit() {
  const result = await assign(route.params.id, userId.value);
  console.log(result.assignment_id);
}
</script>
