<script setup lang="ts">
import { UiCard } from '@bwp91/plugin-ui-kit'
</script>

<template>
  <UiCard title="How to Link Your Account">
    <ol class="uk-steps">
      <li>
        Enter your August <strong>email or phone number</strong> in the August Account Info.
      </li>
      <li>
        Restart Homebridge to receive a <strong>verification code</strong> from August.
      </li>
      <li>
        Enter your <strong>verification code</strong> in the August Account Info.
      </li>
      <li>
        Restart Homebridge again.
      </li>
    </ol>
  </UiCard>
</template>
