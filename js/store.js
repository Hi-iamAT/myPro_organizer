/**
 * Store handles all interaction with localStorage.
 * This centralizes data persistence, making it easier to debug or migrate to a database.
 */
export const Store = {
    save(key, data) {
        try {
            localStorage.setItem(key, JSON.stringify(data));
        } catch (err) {
            console.warn(`Store.save(${key}) failed:`, err);
        }
    },
    get(key, defaultValue = null) {
        try {
            const data = localStorage.getItem(key);
            return data ? JSON.parse(data) : defaultValue;
        } catch (err) {
            console.warn(`Store.get(${key}) failed:`, err);
            return defaultValue;
        }
    },
    remove(key) {
        try {
            localStorage.removeItem(key);
        } catch (err) {
            console.warn(`Store.remove(${key}) failed:`, err);
        }
    }
};
