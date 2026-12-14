import axios from "axios";

const MAX_RETRIES = 5;

/**
 * Axios instance for the Flotiq REST API (`<apiUrl>/api/v1`) with retries on 429 and 5xx/network errors.
 */
function createHttpClient(apiUrl, apiKey, { timeout = 120000, retryDelay = 1000 } = {}) {
    const http = axios.create({
        baseURL: `${apiUrl.replace(/\/+$/, "")}/api/v1`,
        timeout,
        headers: {
            "Content-Type": "application/json;charset=utf-8",
            "X-Auth-Token": apiKey,
        },
    });

    const retry = async (config, waitTime) => {
        config.__retryCount = (config.__retryCount || 0) + 1;
        await new Promise((resolve) => setTimeout(resolve, waitTime));
        return http.request(config);
    };

    http.interceptors.response.use(
        async (response) => {
            const config = response.config;
            if (response.status === 429 && (config.__retryCount || 0) < MAX_RETRIES) {
                const retryAfter = Number.parseInt(response.headers?.["retry-after"], 10);
                return retry(config, Number.isFinite(retryAfter) ? retryAfter * 1000 : retryDelay);
            }
            return response;
        },
        async (error) => {
            const config = error.config;
            const status = error.response?.status;
            const retriable = !error.response || status === 429 || status >= 500;
            if (config && retriable && (config.__retryCount || 0) < MAX_RETRIES) {
                return retry(config, retryDelay * ((config.__retryCount || 0) + 1));
            }
            throw error;
        }
    );

    return http;
}

export { createHttpClient };
