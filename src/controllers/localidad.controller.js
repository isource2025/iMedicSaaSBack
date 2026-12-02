const localidadService = require('../services/localidad.service');
const { resolverLocalidadRenaper } = require('../services/localidadRenaper.service');
const { statusDeError, mensajeDeError } = require('../utils/httpError');

/**
 * Controlador para gestionar la tabla imLocalidades
 */
const localidadController = {
  resolverLocalidadRenaper: async (req, res) => {
    try {
      const { ciudad, provincia, cpostal } = req.body || {};
      const data = await resolverLocalidadRenaper({ ciudad, provincia, cpostal });
      res.json({ success: true, data });
    } catch (error) {
      console.error('Error resolviendo localidad de RENAPER:', error);
      res.status(statusDeError(error)).json({
        success: false,
        data: null,
        message: mensajeDeError(error, 'No se pudo resolver la localidad'),
      });
    }
  },

  /**
   * Obtiene registros de la tabla imLocalidades con paginación y búsqueda
   * @param {Object} req - Objeto de solicitud HTTP
   * @param {Object} res - Objeto de respuesta HTTP
   */
  getLocalidades: async (req, res) => {
    try {
      const { page = 1, limit = 50, search = '', withCount } = req.query;
      
      const parsedPage = Math.max(1, parseInt(page, 10) || 1);
      // Mismo tope que el servicio: catálogo Clarion (imLocalidades) completo.
      const parsedLimit = Math.min(10000, Math.max(1, parseInt(limit, 10) || 50));
      const searchTerm = search ? String(search).trim() : '';

      const localidades = await localidadService.getLocalidades(parsedPage, parsedLimit, searchTerm);

      if (withCount === '1' || withCount === 'true') {
        const totalCount = await localidadService.contarLocalidades(searchTerm);
        const totalPages = Math.ceil(totalCount / parsedLimit);

        return res.status(200).json({
          success: true,
          data: localidades,
          pagination: {
            currentPage: parsedPage,
            totalPages,
            totalCount,
            limit: parsedLimit
          },
          message: 'Localidades obtenidas exitosamente'
        });
      }
      
      res.status(200).json({
        success: true,
        data: localidades,
        message: 'Localidades obtenidas exitosamente'
      });
    } catch (error) {
      console.error('Error en getLocalidades:', error);
      res.status(statusDeError(error)).json({
        success: false,
        message: error.message || 'Error interno del servidor'
      });
    }
  },

  /**
   * Obtiene un registro de la tabla imLocalidades por su valor
   * @param {Object} req - Objeto de solicitud HTTP
   * @param {Object} res - Objeto de respuesta HTTP
   */
  getLocalidadByValor: async (req, res) => {
    try {
      const { valor } = req.params;
      
      if (!valor) {
        return res.status(400).json({
          success: false,
          data: null,
          message: 'Se requiere un valor de localidad'
        });
      }
      
      const localidad = await localidadService.getLocalidadByValor(valor);
      
      if (!localidad) {
        return res.status(404).json({
          success: false,
          data: null,
          message: `No se encontró registro con valor ${valor}`
        });
      }
      
      res.json({
        success: true,
        data: localidad,
        message: 'Registro de localidad obtenido correctamente'
      });
    } catch (error) {
      console.error('Error en controlador de localidad por valor:', error);
      res.status(statusDeError(error)).json({
        success: false,
        data: null,
        message: error.message || 'Error al obtener registro de localidad'
      });
    }
  },

   /**
   * Obtiene un registro de la tabla imLocalidades por su descrpción
   * @param {Object} req - Objeto de solicitud HTTP
   * @param {Object} res - Objeto de respuesta HTTP
   */
  getLocalidadByDescripcion: async (req, res) => {
    try {
      const { localidad } = req.params;

      if (!localidad) {
        return res.status(400).json({
          success: false,
          data: null,
          message: 'Se requiere una descripción de localidad'
        });
      }

      const valor = await localidadService.getLocalidadByDescripcion(localidad);

      if (!valor) {
        return res.status(404).json({
          success: false,
          data: null,
          message: `No se encontró registro con descripción ${localidad}`
        });
      }
      
      res.json({
        data: valor,
      });
    } catch (error) {
      console.error('Error en controlador de localidad por descripción:', error);
      res.status(statusDeError(error)).json({
        success: false,
        data: null,
        message: error.message || 'Error al obtener registro de localidad'
      });
    }
  },

  /**
   * Crea un nuevo registro en la tabla imLocalidades
   * @param {Object} req - Objeto de solicitud HTTP
   * @param {Object} res - Objeto de respuesta HTTP
   */
  createLocalidad: async (req, res) => {
    try {
      const { CodigoPostal, NombreLocalidad, ValorProvincia } = req.body;

      if (!NombreLocalidad) {
        return res.status(400).json({
          success: false,
          message: 'El nombre de la localidad es obligatorio'
        });
      }
      
      const localidadData = {
        CodigoPostal,
        NombreLocalidad,
        ValorProvincia
      };
      
      const result = await localidadService.createLocalidad(localidadData);
      
      res.status(201).json({
        success: true,
        message: 'Registro de localidad creado correctamente'
      });
    } catch (error) {
      console.error('Error en controlador de creación de localidad:', error);
      
      // Si ya existe un registro con el mismo valor
      if (error.message.includes('Ya existe un registro')) {
        return res.status(409).json({
          success: false,
          message: error.message
        });
      }
      
      res.status(statusDeError(error)).json({
        success: false,
        message: error.message || 'Error al crear registro de localidad'
      });
    }
  },

  /**
   * Actualiza un registro existente en la tabla imLocalidades
   * @param {Object} req - Objeto de solicitud HTTP
   * @param {Object} res - Objeto de respuesta HTTP
   */
  updateLocalidad: async (req, res) => {
    try {
      const { valor } = req.params;
      const { CodigoPostal, NombreLocalidad, ValorProvincia } = req.body;
      
      if (!valor) {
        return res.status(400).json({
          success: false,
          message: 'Se requiere un valor de localidad'
        });
      }
      
      // Validar los datos requeridos
      if (!NombreLocalidad) {
        return res.status(400).json({
          success: false,
          message: 'El nombre de la localidad es obligatorio'
        });
      }
      
      // Construir el objeto con los datos a actualizar
      const localidadData = {
        CodigoPostal,
        NombreLocalidad,
        ValorProvincia
      };
      
      const result = await localidadService.updateLocalidad(valor, localidadData);
      
      res.json({
        success: true,
        message: 'Registro de localidad actualizado correctamente'
      });
    } catch (error) {
      console.error('Error en controlador de actualización de localidad:', error);
      
      // Si no existe el registro
      if (error.message.includes('No existe un registro')) {
        return res.status(404).json({
          success: false,
          message: error.message
        });
      }
      
      res.status(statusDeError(error)).json({
        success: false,
        message: error.message || 'Error al actualizar registro de localidad'
      });
    }
  },

  /**
   * Elimina un registro de la tabla imLocalidades
   * @param {Object} req - Objeto de solicitud HTTP
   * @param {Object} res - Objeto de respuesta HTTP
   */
  deleteLocalidad: async (req, res) => {
    try {
      const { valor } = req.params;
      
      if (!valor) {
        return res.status(400).json({
          success: false,
          message: 'Se requiere un valor de localidad'
        });
      }
      
      const result = await localidadService.deleteLocalidad(valor);
      
      res.json({
        success: true,
        message: 'Registro de localidad eliminado correctamente'
      });
    } catch (error) {
      console.error('Error en controlador de eliminación de localidad:', error);
      
      // Si no existe el registro
      if (error.message.includes('No existe un registro')) {
        return res.status(404).json({
          success: false,
          message: error.message
        });
      }
      
      res.status(statusDeError(error)).json({
        success: false,
        message: error.message || 'Error al eliminar registro de localidad'
      });
    }
  }
};

module.exports = localidadController;
