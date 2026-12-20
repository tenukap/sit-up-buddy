// The 24 Kenney Cube Pets (CC0) in public/pets/, and the saved choice.

const NAMES = [
  "beaver", "bee", "bunny", "cat", "caterpillar", "chick", "cow", "crab",
  "deer", "dog", "elephant", "fish", "fox", "giraffe", "hog", "koala",
  "lion", "monkey", "panda", "parrot", "penguin", "pig", "polar", "tiger",
];

const LABELS = { polar: "Polar bear" };

export const PETS = NAMES.map((name) => ({
  id: `animal-${name}`,
  label: LABELS[name] ?? name[0].toUpperCase() + name.slice(1),
  model: `/pets/animal-${name}.glb`,
  preview: `/pets/previews/animal-${name}.png`,
}));

export function findPet(id) {
  return PETS.find((pet) => pet.id === id) ?? null;
}

const STORAGE_KEY = "posturePet.petId";

/** The saved pet, or null if none was saved (or it no longer exists). */
export function loadSavedPet() {
  return findPet(localStorage.getItem(STORAGE_KEY));
}

export function savePet(pet) {
  localStorage.setItem(STORAGE_KEY, pet.id);
}
