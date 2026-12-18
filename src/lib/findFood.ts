import { getCachedFood } from './foodApi';
import { FOOD_BY_ID } from './localFoods';
import type { AppData, Food } from './types';

export function findFood(id: string, data: AppData): Food | undefined {
  return (
    getCachedFood(id) ??
    data.customFoods.find((f) => f.id === id) ??
    FOOD_BY_ID.get(id) ??
    [...data.entries].reverse().find((e) => e.food.id === id)?.food
  );
}
